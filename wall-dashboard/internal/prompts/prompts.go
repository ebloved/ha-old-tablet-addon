// Package prompts talks to a generic "remote prompts" endpoint.
//
// The panel does not know what produced a prompt: it receives a neutral list
// of questions and confirmations, renders it, and posts answers back. The
// endpoint is intentionally separate from Home Assistant so the add-on stays
// useful without any particular agent or automation stack.
package prompts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
)

var ErrDisabled = errors.New("remote prompts are disabled")

const maxItems = 20

type Option struct {
	Value       string `json:"value"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

type Field struct {
	Key         string   `json:"key"`
	Type        string   `json:"type"`
	Title       string   `json:"title,omitempty"`
	Description string   `json:"description,omitempty"`
	Required    bool     `json:"required,omitempty"`
	Options     []Option `json:"options,omitempty"`
	Custom      bool     `json:"custom,omitempty"`
	Placeholder string   `json:"placeholder,omitempty"`
}

type Choice struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

type Item struct {
	ID          string   `json:"id"`
	Kind        string   `json:"kind"`
	Source      string   `json:"source,omitempty"`
	Session     string   `json:"session,omitempty"`
	SessionID   string   `json:"session_id,omitempty"`
	Title       string   `json:"title,omitempty"`
	Body        string   `json:"body,omitempty"`
	Context     string   `json:"context,omitempty"`
	Fields      []Field  `json:"fields,omitempty"`
	Action      string   `json:"action,omitempty"`
	Resources   []string `json:"resources,omitempty"`
	Choices     []Choice `json:"choices,omitempty"`
	Link        string   `json:"link,omitempty"`
	OpenSession bool     `json:"open_session,omitempty"`
	Created     int64    `json:"created,omitempty"`
}

type envelope struct {
	Items []Item `json:"items"`
}

type Cache struct {
	url      string
	token    string
	interval time.Duration
	log      *slog.Logger
	httpc    *http.Client

	mu       sync.Mutex
	items    []Item
	raw      string
	subs     map[chan struct{}]struct{}
	lastErr  string
	failures int
}

func New(url, token string, interval time.Duration, log *slog.Logger) *Cache {
	if interval <= 0 {
		interval = 3 * time.Second
	}
	return &Cache{
		url:      strings.TrimRight(strings.TrimSpace(url), "/"),
		token:    strings.TrimSpace(token),
		interval: interval,
		log:      log,
		httpc:    &http.Client{Timeout: 6 * time.Second},
		subs:     make(map[chan struct{}]struct{}),
	}
}

func (c *Cache) Enabled() bool {
	return c != nil && c.url != ""
}

func (c *Cache) Run(ctx context.Context) {
	if !c.Enabled() {
		return
	}
	t := time.NewTicker(c.interval)
	defer t.Stop()
	c.poll(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			c.poll(ctx)
		}
	}
}

func (c *Cache) poll(ctx context.Context) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.url+"/pending", nil)
	if err != nil {
		c.fail(err.Error())
		return
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.httpc.Do(req)
	if err != nil {
		c.fail(err.Error())
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		c.fail(fmt.Sprintf("status %d", resp.StatusCode))
		return
	}
	var env envelope
	if err := json.NewDecoder(io.LimitReader(resp.Body, 256<<10)).Decode(&env); err != nil {
		c.fail("bad json: " + err.Error())
		return
	}
	items := sanitize(env.Items)
	body, _ := json.Marshal(items)
	fingerprint := string(body)

	c.mu.Lock()
	changed := fingerprint != c.raw
	c.raw = fingerprint
	if changed {
		c.items = items
	}
	c.lastErr = ""
	c.failures = 0
	subs := make([]chan struct{}, 0, len(c.subs))
	if changed {
		for ch := range c.subs {
			subs = append(subs, ch)
		}
	}
	c.mu.Unlock()

	if !changed {
		return
	}
	for _, ch := range subs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

// fail keeps the last snapshot through a short outage, then drops it so a
// panel does not show a stale question that can no longer be answered.
func (c *Cache) fail(msg string) {
	c.mu.Lock()
	c.failures++
	first := c.lastErr == ""
	c.lastErr = msg
	clear := c.failures >= 3 && len(c.items) > 0
	subs := make([]chan struct{}, 0, len(c.subs))
	if clear {
		c.items = nil
		c.raw = ""
		for ch := range c.subs {
			subs = append(subs, ch)
		}
	}
	c.mu.Unlock()
	if first && c.log != nil {
		c.log.Warn("remote prompts unavailable", "err", msg)
	}
	for _, ch := range subs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

func (c *Cache) Snapshot() []Item {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]Item, len(c.items))
	copy(out, c.items)
	return out
}

func (c *Cache) Subscribe() chan struct{} {
	ch := make(chan struct{}, 1)
	c.mu.Lock()
	c.subs[ch] = struct{}{}
	c.mu.Unlock()
	return ch
}

func (c *Cache) Unsubscribe(ch chan struct{}) {
	c.mu.Lock()
	if _, ok := c.subs[ch]; ok {
		delete(c.subs, ch)
		close(ch)
	}
	c.mu.Unlock()
}

// Reply sends an answer. Questions carry a map of field values; confirmations
// carry a single choice id.
func (c *Cache) Reply(ctx context.Context, id string, answers map[string]any, choice string) error {
	if !c.Enabled() {
		return ErrDisabled
	}
	body := map[string]any{"id": id}
	if answers != nil {
		body["answers"] = answers
	}
	if choice != "" {
		body["choice"] = choice
	}
	var out struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := c.post(ctx, "/reply", body, &out); err != nil {
		return err
	}
	if !out.OK {
		if out.Error == "" {
			out.Error = "rejected"
		}
		return errors.New(out.Error)
	}
	return nil
}

// Focus asks the endpoint to bring the owning session to the foreground. It
// returns a fallback URL when the endpoint cannot raise a local app.
func (c *Cache) Focus(ctx context.Context, id string) (string, bool, error) {
	if !c.Enabled() {
		return "", false, ErrDisabled
	}
	var out struct {
		OK    bool   `json:"ok"`
		URL   string `json:"url"`
		Error string `json:"error"`
	}
	if err := c.post(ctx, "/focus", map[string]any{"id": id}, &out); err != nil {
		return "", false, err
	}
	return out.URL, out.OK, nil
}

func (c *Cache) post(ctx context.Context, path string, body any, out any) error {
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url+path, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.httpc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 400 {
		var e struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(data, &e)
		if e.Error == "" {
			e.Error = "status " + resp.Status
		}
		return errors.New(e.Error)
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}

func sanitize(in []Item) []Item {
	if len(in) == 0 {
		return nil
	}
	if len(in) > maxItems {
		in = in[:maxItems]
	}
	out := make([]Item, 0, len(in))
	for _, item := range in {
		item.ID = clip(item.ID, 160)
		if item.ID == "" {
			continue
		}
		if item.Kind != "question" && item.Kind != "permission" {
			continue
		}
		item.Source = clip(item.Source, 40)
		item.Session = clip(item.Session, 120)
		item.SessionID = clip(item.SessionID, 80)
		item.Title = clip(item.Title, 160)
		item.Body = clip(item.Body, 1200)
		item.Context = clip(item.Context, 600)
		item.Action = clip(item.Action, 80)
		item.Link = clip(item.Link, 500)
		if !strings.HasPrefix(item.Link, "http://") && !strings.HasPrefix(item.Link, "https://") {
			item.Link = ""
		}
		if len(item.Resources) > 8 {
			item.Resources = item.Resources[:8]
		}
		for i := range item.Resources {
			item.Resources[i] = clip(item.Resources[i], 400)
		}
		if len(item.Fields) > 8 {
			item.Fields = item.Fields[:8]
		}
		for i := range item.Fields {
			f := &item.Fields[i]
			f.Key = clip(f.Key, 80)
			f.Type = clip(f.Type, 20)
			f.Title = clip(f.Title, 160)
			f.Description = clip(f.Description, 300)
			f.Placeholder = clip(f.Placeholder, 120)
			if len(f.Options) > 12 {
				f.Options = f.Options[:12]
			}
			for j := range f.Options {
				f.Options[j].Value = clip(f.Options[j].Value, 200)
				f.Options[j].Label = clip(f.Options[j].Label, 160)
				f.Options[j].Description = clip(f.Options[j].Description, 200)
			}
		}
		if len(item.Choices) > 4 {
			item.Choices = item.Choices[:4]
		}
		for i := range item.Choices {
			item.Choices[i].ID = clip(item.Choices[i].ID, 40)
			item.Choices[i].Label = clip(item.Choices[i].Label, 80)
		}
		out = append(out, item)
	}
	return out
}

func clip(s string, n int) string {
	s = strings.TrimSpace(s)
	if n <= 0 {
		return ""
	}
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}
