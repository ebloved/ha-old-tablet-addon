package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"oldtabletdash/internal/config"
	"oldtabletdash/internal/ha"
	"oldtabletdash/internal/prompts"
	"oldtabletdash/internal/rss"
	"oldtabletdash/internal/theming"
	"oldtabletdash/internal/web"
)

type options struct {
	RSSRefresh   int    `json:"rss_refresh"`
	LogLevel     string `json:"log_level"`
	PromptsURL   string `json:"prompts_url"`
	PromptsToken string `json:"prompts_token"`
	PromptsPoll  int    `json:"prompts_poll"`
	PromptsSound bool   `json:"prompts_sound"`
}

func main() {
	opts := loadOptions()
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: level(opts.LogLevel)}))
	slog.SetDefault(log)

	dataDir := os.Getenv("DASH_DATA")
	if dataDir == "" {
		if st, err := os.Stat("/data"); err == nil && st.IsDir() {
			dataDir = "/data"
		} else {
			dataDir = "./data"
		}
	}

	store, err := config.NewStore(dataDir)
	if err != nil {
		log.Error("cannot load config", "err", err)
		os.Exit(1)
	}

	base := os.Getenv("HA_URL")
	token := os.Getenv("HA_TOKEN")
	if t := os.Getenv("SUPERVISOR_TOKEN"); t != "" {
		base = "http://supervisor/core"
		token = t
	}
	if base == "" {
		base = "http://supervisor/core"
	}

	log.Info("starting", "ha_base", base, "token_set", token != "", "data_dir", dataDir)
	if token == "" {
		log.Error("SUPERVISOR_TOKEN is empty: the add-on is not seeing the container environment; check that the image starts the binary directly (no s6 /init)")
	}

	hac := ha.New(base, token, log)
	hac.SetThemeHandler(func(theme string) {
		c, err := store.SetTheme(theme)
		if err != nil {
			log.Warn("theme update failed", "err", err)
			return
		}
		log.Info("theme updated from home assistant", "theme", c.Theme)
	})
	feeds := rss.New(time.Duration(opts.RSSRefresh)*time.Second, log)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pc := prompts.New(opts.PromptsURL, opts.PromptsToken, time.Duration(opts.PromptsPoll)*time.Second, log)
	go pc.Run(ctx)
	if pc.Enabled() {
		log.Info("remote prompts enabled", "poll", opts.PromptsPoll)
	}

	go hac.Run(ctx)

	themeTick := 30 * time.Second
	if v := os.Getenv("THEME_TICK"); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			themeTick = d
		}
	}
	go func() {
		t := time.NewTicker(themeTick)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if theme, ok := theming.Evaluate(store.Get(), hac); ok {
					if _, err := store.SetTheme(theme); err != nil {
						log.Warn("theme update failed", "err", err)
					}
				}
			}
		}
	}()

	ingressAddr := env("INGRESS_ADDR", ":8080")
	tabletAddr := env("TABLET_ADDR", ":8088")

	ingress := &http.Server{
		Addr:              ingressAddr,
		Handler:           web.New(store, hac, feeds, pc, opts.PromptsSound, log, true).Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	tablet := &http.Server{
		Addr:              tabletAddr,
		Handler:           web.New(store, hac, feeds, pc, opts.PromptsSound, log, false).Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 2)
	go func() {
		log.Info("ingress listening", "addr", ingressAddr)
		errCh <- ingress.ListenAndServe()
	}()
	go func() {
		log.Info("tablet listening", "addr", tabletAddr)
		errCh <- tablet.ListenAndServe()
	}()

	go func() {
		if err := <-errCh; err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("server failed", "err", err)
			stop()
		}
	}()

	<-ctx.Done()
	log.Info("shutting down")

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = ingress.Shutdown(shutdownCtx)
	_ = tablet.Shutdown(shutdownCtx)
}

func loadOptions() options {
	o := options{RSSRefresh: 600, LogLevel: "info", PromptsPoll: 3, PromptsSound: true}
	b, err := os.ReadFile("/data/options.json")
	if err == nil {
		_ = json.Unmarshal(b, &o)
	}
	if v := os.Getenv("PROMPTS_URL"); v != "" {
		o.PromptsURL = v
	}
	if v := os.Getenv("PROMPTS_TOKEN"); v != "" {
		o.PromptsToken = v
	}
	if v := os.Getenv("PROMPTS_POLL"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			o.PromptsPoll = n
		}
	}
	if v := os.Getenv("PROMPTS_SOUND"); v != "" {
		o.PromptsSound = v != "0" && v != "false"
	}
	if o.RSSRefresh <= 0 {
		o.RSSRefresh = 600
	}
	if o.PromptsPoll < 1 || o.PromptsPoll > 60 {
		o.PromptsPoll = 3
	}
	return o
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func level(s string) slog.Level {
	switch s {
	case "debug":
		return slog.LevelDebug
	case "warn", "warning":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}
