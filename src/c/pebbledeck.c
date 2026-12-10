/*
 * PebbleDeck - use a Pebble as an OpenDeck device.
 *
 * The watch is a 3x3 grid of keys in OpenDeck. Each row belongs to one of the
 * Up, Select and Down buttons:
 *
 *   column 0: info key  - shows content; tappable on touchscreen watches
 *   column 1: long press (hold) of the row's button
 *   column 2: short press of the row's button (next to the physical button)
 *
 * Key index = row * 3 + column, OpenDeck's key position. Back presses the
 * device's dial. The phone side (src/pkjs) talks to the PebbleDeck OpenDeck
 * plugin over a WebSocket and relays button events and key images over
 * AppMessage.
 */
#include <pebble.h>

#define NUM_COLS 3
#define NUM_ROWS 3
#define NUM_SLOTS (NUM_COLS * NUM_ROWS)
#define COL_INFO 0
#define COL_HOLD 1
#define COL_PRESS 2

#define OUTBOX_QUEUE 16
#define QUEUE_RESERVED 4        /* slots kept free for key releases */
#define RELEASE_RETRIES 5       /* quick retries for essential events */
#define ESSENTIAL_RETRIES 40    /* ...and slower ones while the phone is there */
#define ESSENTIAL_RETRY_MAX_MS 2000
#define SYNC_RETRY_MS 5000      /* ask the phone to resync again if it stays quiet */
#define HEADER_H 18
#define FLASH_MS 160
#define TILE_GAP 2
#define TOAST_MS 3500

/* Values of PRESSED sent to the phone together with BUTTON. */
#define PRESS_UP 0
#define PRESS_DOWN 1
#define PRESS_CLICK 2

/* Watches with a touchscreen. */
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
#define HAS_TOUCH 1
#endif

#define PERSIST_TOUCH_MODE 1

/* The enums below must match src/pkjs/protocol.js */
typedef enum {
  STATUS_UNCONFIGURED = 0,
  STATUS_CONNECTING = 1,
  STATUS_CONNECTED = 2,
  STATUS_ERROR = 3,
} ConnStatus;

typedef enum {
  VIBE_NONE = 0,
  VIBE_CONFIRM = 1,
  VIBE_DIAL = 2,
  VIBE_ERROR = 3,
} VibeKind;

typedef enum {
  TOUCH_OFF = 0,
  TOUCH_LEFT = 1,
  TOUCH_ALL = 2,
} TouchMode;

typedef struct {
  uint32_t bg;            /* 0xRRGGBB: the key's colour when it has no image */
  bool local_pressed;     /* user is holding / just clicked it */
  GBitmap *img;           /* OpenDeck's rendering of the key, if sent */
} Slot;

/* OutEvent.button values other than a slot index. */
#define EVENT_DIAL (-1)
#define EVENT_READY (-2)

/* READY values: the watch (re)started or got the phone back and needs
 * everything resent, or it is only answering the phone's question. */
#define READY_RESYNC 1
#define READY_REPLY 2

typedef struct {
  int8_t button;          /* slot index, EVENT_DIAL or EVENT_READY */
  int8_t value;           /* PRESS_*, or READY_* for EVENT_READY */
  uint8_t tries;          /* failed send attempts so far */
} OutEvent;

static Window *s_window;
static Layer *s_canvas;

static Slot s_slots[NUM_SLOTS];
static ConnStatus s_status = STATUS_CONNECTING;
static char s_status_text[96] = "Waiting for phone...";
static AppTimer *s_flash_timers[NUM_SLOTS];
static TouchMode s_touch_mode = TOUCH_LEFT;
static char s_toast[96];
static AppTimer *s_toast_timer;

/* Button images: side of the square image in pixels (0 = not supported)
 * and the bytes one takes on the wire. Colour watches get one GColor8 byte
 * per pixel, black & white ones 1 bit per pixel (rows padded to a byte,
 * leftmost pixel in the lowest bit). */
static int16_t s_img_side;
static uint16_t s_img_bytes;
#define IMG_FORMAT PBL_IF_COLOR_ELSE(8, 1)
#define IMG_ROW_BYTES(side) PBL_IF_COLOR_ELSE((side), ((side) + 7) / 8)

static AppTimer *s_retry_timer;
static OutEvent s_queue[OUTBOX_QUEUE];
static int s_queue_head;
static int s_queue_len;
static bool s_sending;
/* Asked the phone to resync and no status has come back yet. */
static bool s_awaiting_sync;
static AppTimer *s_sync_timer;

static void prv_redraw(void) {
  /* Timers and callbacks can still fire while the app is shutting down. */
  if (s_canvas) {
    layer_mark_dirty(s_canvas);
  }
}

/* ------------------------------------------------------------------------ */
/* Vibration                                                                 */
/* ------------------------------------------------------------------------ */

static void prv_vibe(VibeKind kind) {
  static const uint32_t confirm[] = { 60 };
  static const uint32_t dial[] = { 50, 90, 50 };
  static const uint32_t error[] = { 350 };
  VibePattern pat;
  switch (kind) {
    case VIBE_CONFIRM: pat = (VibePattern){ .durations = confirm, .num_segments = ARRAY_LENGTH(confirm) }; break;
    case VIBE_DIAL:    pat = (VibePattern){ .durations = dial,    .num_segments = ARRAY_LENGTH(dial) };    break;
    case VIBE_ERROR:   pat = (VibePattern){ .durations = error,   .num_segments = ARRAY_LENGTH(error) };   break;
    default: return;
  }
  vibes_cancel();
  vibes_enqueue_custom_pattern(pat);
}

/* ------------------------------------------------------------------------ */
/* Outgoing AppMessage queue                                                 */
/* ------------------------------------------------------------------------ */

static void prv_send_next(void);

static void prv_retry_fired(void *data) {
  s_retry_timer = NULL;
  prv_send_next();
}

static void prv_schedule_retry(uint32_t ms) {
  if (!s_retry_timer) {
    s_retry_timer = app_timer_register(ms, prv_retry_fired, NULL);
  }
}

static bool prv_is_release(const OutEvent *ev) {
  return ev->button >= 0 && ev->value == PRESS_UP;
}

/* Events that must get through: releases (or a key stays held in
 * OpenDeck) and the resync request after the phone reconnects. */
static bool prv_is_essential(const OutEvent *ev) {
  return prv_is_release(ev) || ev->button == EVENT_READY;
}

static void prv_send_next(void) {
  if (s_sending || s_queue_len == 0 || s_retry_timer) {
    return;
  }
  DictionaryIterator *iter;
  if (app_message_outbox_begin(&iter) != APP_MSG_OK) {
    /* Outbox busy and no callback is guaranteed to follow, so poll again. */
    prv_schedule_retry(100);
    return;
  }
  OutEvent ev = s_queue[s_queue_head];
  if (ev.button == EVENT_DIAL) {
    dict_write_int8(iter, MESSAGE_KEY_DIAL, ev.value);
  } else if (ev.button == EVENT_READY) {
    /* Also tells the phone what button images this watch can show. */
    dict_write_int8(iter, MESSAGE_KEY_READY, ev.value);
    dict_write_int16(iter, MESSAGE_KEY_IMG_SIZE, s_img_side);
    dict_write_int8(iter, MESSAGE_KEY_IMG_FORMAT, IMG_FORMAT);
  } else {
    dict_write_int8(iter, MESSAGE_KEY_BUTTON, ev.button);
    dict_write_int8(iter, MESSAGE_KEY_PRESSED, ev.value);
  }
  if (app_message_outbox_send() == APP_MSG_OK) {
    s_sending = true;
  } else {
    prv_schedule_retry(100);
  }
}

/* Returns false if the queue was full and the event was dropped. */
static bool prv_enqueue(int8_t button, int8_t value) {
  OutEvent ev = { .button = button, .value = value, .tries = 0 };
  /* Keep room for releases so a held key can always be let go. */
  int limit = prv_is_essential(&ev) ? OUTBOX_QUEUE : OUTBOX_QUEUE - QUEUE_RESERVED;
  if (s_queue_len >= limit) {
    APP_LOG(APP_LOG_LEVEL_WARNING, "outbox queue full, dropping event");
    return false;
  }
  int idx = (s_queue_head + s_queue_len) % OUTBOX_QUEUE;
  s_queue[idx] = ev;
  s_queue_len++;
  prv_send_next();
  return true;
}

static void prv_dequeue(void) {
  if (s_queue_len > 0) {
    s_queue_head = (s_queue_head + 1) % OUTBOX_QUEUE;
    s_queue_len--;
  }
}

static void prv_outbox_sent(DictionaryIterator *iter, void *context) {
  s_sending = false;
  prv_dequeue();
  prv_send_next();
}

static void prv_outbox_failed(DictionaryIterator *iter, AppMessageResult reason, void *context) {
  APP_LOG(APP_LOG_LEVEL_WARNING, "outbox failed: %d", (int)reason);
  s_sending = false;
  OutEvent *ev = &s_queue[s_queue_head];
  /* Releases and resync requests keep trying while the phone is there (a
   * lost release leaves the key held in OpenDeck); after a disconnect the
   * resync on reconnect releases everything anyway. */
  if (s_queue_len > 0 && prv_is_essential(ev) &&
      (ev->tries < RELEASE_RETRIES ||
       (ev->tries < ESSENTIAL_RETRIES && connection_service_peek_pebble_app_connection()))) {
    ev->tries++;
    uint32_t delay = 150 * ev->tries;
    prv_schedule_retry(delay < ESSENTIAL_RETRY_MAX_MS ? delay : ESSENTIAL_RETRY_MAX_MS);
    return;
  }
  /* Drop anything else: replaying a stale press later would be surprising. */
  bool silent = s_queue_len > 0 && prv_is_essential(ev);
  prv_dequeue();
  if (!silent) {
    prv_vibe(VIBE_ERROR);
  }
  prv_send_next();
}

/* ------------------------------------------------------------------------ */
/* Incoming AppMessage                                                       */
/* ------------------------------------------------------------------------ */

static void prv_set_touch_mode(TouchMode mode);

static void prv_toast_done(void *data) {
  s_toast_timer = NULL;
  s_toast[0] = '\0';
  prv_redraw();
}

#ifdef HAS_TOUCH
static void prv_toast_dismiss(void) {
  if (s_toast_timer) {
    app_timer_cancel(s_toast_timer);
  }
  prv_toast_done(NULL);
}
#endif

static void prv_free_image(Slot *s) {
  if (s->img) {
    gbitmap_destroy(s->img);
    s->img = NULL;
  }
}

/* Store a button image, or drop it if `data` is NULL or the wrong size. */
static void prv_set_image(Slot *s, const uint8_t *data, uint16_t len) {
  if (!data || s_img_side == 0 || len != s_img_bytes) {
    prv_free_image(s);
    return;
  }
  if (!s->img) {
    s->img = gbitmap_create_blank(GSize(s_img_side, s_img_side),
                                  PBL_IF_COLOR_ELSE(GBitmapFormat8Bit, GBitmapFormat1Bit));
    if (!s->img) {
      APP_LOG(APP_LOG_LEVEL_WARNING, "no memory for button image");
      return;
    }
  }
  uint8_t *dst = gbitmap_get_data(s->img);
  uint16_t stride = gbitmap_get_bytes_per_row(s->img);
  uint16_t row = IMG_ROW_BYTES(s_img_side);
  for (int y = 0; y < s_img_side; y++) {
    memcpy(dst + y * stride, data + y * row, row);
  }
}

/* A tuple that is a 32-bit int (as PebbleKit JS sends numbers), or NULL. */
static Tuple *prv_find_int(DictionaryIterator *iter, uint32_t key) {
  Tuple *t = dict_find(iter, key);
  return (t && (t->type == TUPLE_INT || t->type == TUPLE_UINT) && t->length == 4) ? t : NULL;
}

static Tuple *prv_find_string(DictionaryIterator *iter, uint32_t key) {
  Tuple *t = dict_find(iter, key);
  return (t && t->type == TUPLE_CSTRING && t->length > 0) ? t : NULL;
}

static void prv_inbox_received(DictionaryIterator *iter, void *context) {
  Tuple *t;

  if ((t = prv_find_int(iter, MESSAGE_KEY_CLEAR))) {
    for (int i = 0; i < NUM_SLOTS; i++) {
      prv_free_image(&s_slots[i]);
      s_slots[i].bg = 0;
    }
  }

  if ((t = prv_find_int(iter, MESSAGE_KEY_SLOT))) {
    int slot = t->value->int32;
    Tuple *bg = prv_find_int(iter, MESSAGE_KEY_BG_COLOR);
    if (slot >= 0 && slot < NUM_SLOTS && bg) {
      s_slots[slot].bg = (uint32_t)bg->value->int32 & 0xFFFFFF;
    }
  }

  if ((t = prv_find_int(iter, MESSAGE_KEY_IMG_SLOT))) {
    int slot = t->value->int32;
    if (slot >= 0 && slot < NUM_SLOTS) {
      Tuple *d = dict_find(iter, MESSAGE_KEY_IMG_DATA);
      prv_set_image(&s_slots[slot], d ? d->value->data : NULL, d ? d->length : 0);
    }
  }

  if ((t = prv_find_int(iter, MESSAGE_KEY_STATUS))) {
    s_status = (ConnStatus)t->value->int32;
    s_awaiting_sync = false;
  }

  if ((t = prv_find_string(iter, MESSAGE_KEY_STATUS_TEXT))) {
    strncpy(s_status_text, t->value->cstring, sizeof(s_status_text) - 1);
    s_status_text[sizeof(s_status_text) - 1] = '\0';
  }

  if ((t = prv_find_string(iter, MESSAGE_KEY_TOAST))) {
    strncpy(s_toast, t->value->cstring, sizeof(s_toast) - 1);
    s_toast[sizeof(s_toast) - 1] = '\0';
    if (s_toast_timer) {
      app_timer_reschedule(s_toast_timer, TOAST_MS);
    } else {
      s_toast_timer = app_timer_register(TOAST_MS, prv_toast_done, NULL);
    }
  }

  if ((t = prv_find_int(iter, MESSAGE_KEY_TOUCH_MODE))) {
    prv_set_touch_mode((TouchMode)t->value->int32);
  }

  if ((t = prv_find_int(iter, MESSAGE_KEY_VIBE))) {
    prv_vibe((VibeKind)t->value->int32);
  }

  /* The phone has just started: tell it what this watch can show. */
  if ((t = prv_find_int(iter, MESSAGE_KEY_READY))) {
    prv_enqueue(EVENT_READY, READY_REPLY);
  }

  prv_redraw();
}

static void prv_inbox_dropped(AppMessageResult reason, void *context) {
  APP_LOG(APP_LOG_LEVEL_WARNING, "inbox dropped: %d", (int)reason);
}

/* ------------------------------------------------------------------------ */
/* Pressing keys                                                             */
/* ------------------------------------------------------------------------ */

/* Returns false (and buzzes) if presses can't currently reach OpenDeck. */
static bool prv_check_connected(void) {
  if (s_status == STATUS_CONNECTED) {
    return true;
  }
  prv_vibe(VIBE_ERROR);
  prv_redraw();
  return false;
}

static void prv_flash_done(void *data) {
  int slot = (int)data;
  s_flash_timers[slot] = NULL;
  s_slots[slot].local_pressed = false;
  prv_redraw();
}

/* A full press + release (short click or tap). */
static void prv_click_slot(int slot) {
  if (!prv_check_connected()) {
    return;
  }
  if (!prv_enqueue(slot, PRESS_CLICK)) {
    prv_vibe(VIBE_ERROR);
    return;
  }
  s_slots[slot].local_pressed = true;
  if (s_flash_timers[slot]) {
    app_timer_reschedule(s_flash_timers[slot], FLASH_MS);
  } else {
    s_flash_timers[slot] = app_timer_register(FLASH_MS, prv_flash_done, (void *)slot);
  }
  prv_redraw();
}

/* Start holding a key down. Returns true if a matching release must be sent. */
static bool prv_hold_slot(int slot) {
  if (!prv_check_connected()) {
    return false;
  }
  if (s_flash_timers[slot]) {
    app_timer_cancel(s_flash_timers[slot]);
    s_flash_timers[slot] = NULL;
  }
  if (!prv_enqueue(slot, PRESS_DOWN)) {
    prv_vibe(VIBE_ERROR);
    return false;
  }
  s_slots[slot].local_pressed = true;
  prv_redraw();
  return true;
}

static void prv_release_slot(int slot) {
  s_slots[slot].local_pressed = false;
  /* Always release, even if the connection dropped meanwhile. */
  prv_enqueue(slot, PRESS_UP);
  prv_redraw();
}

/* ------------------------------------------------------------------------ */
/* Buttons                                                                   */
/* ------------------------------------------------------------------------ */

static bool s_hold_active[NUM_ROWS];

static int prv_row_for(ButtonId id) {
  return id == BUTTON_ID_UP ? 0 : (id == BUTTON_ID_SELECT ? 1 : 2);
}

static void prv_click(ClickRecognizerRef rec, void *context) {
  int row = prv_row_for(click_recognizer_get_button_id(rec));
  prv_click_slot(row * NUM_COLS + COL_PRESS);
}

static void prv_hold_down(ClickRecognizerRef rec, void *context) {
  int row = prv_row_for(click_recognizer_get_button_id(rec));
  s_hold_active[row] = prv_hold_slot(row * NUM_COLS + COL_HOLD);
}

static void prv_hold_up(ClickRecognizerRef rec, void *context) {
  int row = prv_row_for(click_recognizer_get_button_id(rec));
  if (!s_hold_active[row]) {
    /* The down was rejected (not connected), so there is nothing to release. */
    return;
  }
  s_hold_active[row] = false;
  prv_release_slot(row * NUM_COLS + COL_HOLD);
}

static void prv_back_click(ClickRecognizerRef rec, void *context) {
  if (!prv_check_connected()) {
    return;
  }
  if (!prv_enqueue(EVENT_DIAL, PRESS_CLICK)) {
    prv_vibe(VIBE_ERROR);
  }
}

static void prv_back_double(ClickRecognizerRef rec, void *context) {
  /* Only here so a single Back click waits for release (see below). */
}

static void prv_click_config(void *context) {
  const ButtonId ids[] = { BUTTON_ID_UP, BUTTON_ID_SELECT, BUTTON_ID_DOWN };
  for (unsigned i = 0; i < ARRAY_LENGTH(ids); i++) {
    window_single_click_subscribe(ids[i], prv_click);
    window_long_click_subscribe(ids[i], 0, prv_hold_down, prv_hold_up);
  }
  /* Holding Back always quits the app (system behaviour), so only the
   * short press is ours: it presses the dial. A single click with nothing
   * else subscribed fires as soon as the button goes down, which would
   * press the dial on the way out too; subscribing a double click makes it
   * wait for the release. A double click is just two dial presses. */
  window_single_click_subscribe(BUTTON_ID_BACK, prv_back_click);
  window_multi_click_subscribe(BUTTON_ID_BACK, 2, 2, 0, false, prv_back_double);
}

/* ------------------------------------------------------------------------ */
/* Layout                                                                    */
/* ------------------------------------------------------------------------ */

/* Area the 3x3 grid occupies. */
static GRect prv_grid_rect(GRect bounds) {
#ifdef PBL_ROUND
  /* A 4:3 rectangle inscribed in the round display (0.8^2 + 0.6^2 = 1). */
  int16_t w = bounds.size.w * 79 / 100;
  int16_t h = bounds.size.h * 59 / 100;
  return GRect((bounds.size.w - w) / 2, (bounds.size.h - h) / 2, w, h);
#else
  return GRect(2, HEADER_H, bounds.size.w - 4, bounds.size.h - HEADER_H - 2);
#endif
}

static GRect prv_tile_rect(GRect grid, int row, int col) {
  int16_t tile_w = (grid.size.w - TILE_GAP * (NUM_COLS - 1)) / NUM_COLS;
  int16_t tile_h = (grid.size.h - TILE_GAP * (NUM_ROWS - 1)) / NUM_ROWS;
  return GRect(grid.origin.x + col * (tile_w + TILE_GAP), grid.origin.y + row * (tile_h + TILE_GAP),
               tile_w, tile_h);
}

/* ------------------------------------------------------------------------ */
/* Touch                                                                     */
/* ------------------------------------------------------------------------ */

#ifdef HAS_TOUCH
static int s_touch_slot = -1;     /* slot being touched, -1 if none */
static bool s_touch_held;         /* a down has been sent for s_touch_slot */
static bool s_touch_subscribed;

static bool prv_touchable(int slot) {
  switch (s_touch_mode) {
    case TOUCH_ALL: return true;
    case TOUCH_LEFT: return slot % NUM_COLS == COL_INFO;
    default: return false;
  }
}

static int prv_slot_at(int16_t x, int16_t y) {
  if (!s_canvas) {
    return -1;
  }
  GRect grid = prv_grid_rect(layer_get_bounds(s_canvas));
  for (int row = 0; row < NUM_ROWS; row++) {
    for (int col = 0; col < NUM_COLS; col++) {
      GRect tile = prv_tile_rect(grid, row, col);
      GPoint point = GPoint(x, y);
      if (grect_contains_point(&tile, &point)) {
        return row * NUM_COLS + col;
      }
    }
  }
  return -1;
}

static void prv_touch_handler(const TouchEvent *event, void *context) {
  switch (event->type) {
    case TouchEvent_Touchdown: {
      /* A missed liftoff must not leave the last key held. */
      if (s_touch_slot >= 0 && s_touch_held) {
        prv_release_slot(s_touch_slot);
      }
      s_touch_slot = -1;
      s_touch_held = false;
      /* Contact while the watch was idle (a sleeve, say) presses nothing. */
      if (event->non_navigational) {
        break;
      }
      /* A tap on a message just dismisses it. */
      if (s_toast[0]) {
        prv_toast_dismiss();
        break;
      }
      int slot = prv_slot_at(event->x, event->y);
      if (slot >= 0 && prv_touchable(slot)) {
        s_touch_slot = slot;
        s_touch_held = prv_hold_slot(slot);
      }
      break;
    }
    case TouchEvent_Liftoff:
      if (s_touch_slot >= 0 && s_touch_held) {
        prv_release_slot(s_touch_slot);
      }
      s_touch_slot = -1;
      s_touch_held = false;
      break;
    default:
      break;
  }
}

static void prv_update_touch_subscription(void) {
  bool want = s_touch_mode != TOUCH_OFF && touch_service_is_enabled();
  if (want && !s_touch_subscribed) {
    touch_service_subscribe(prv_touch_handler, NULL);
    s_touch_subscribed = true;
  } else if (!want && s_touch_subscribed) {
    if (s_touch_slot >= 0 && s_touch_held) {
      prv_release_slot(s_touch_slot);
    }
    s_touch_slot = -1;
    s_touch_held = false;
    touch_service_unsubscribe();
    s_touch_subscribed = false;
  }
}
#endif

static void prv_set_touch_mode(TouchMode mode) {
  if (mode > TOUCH_ALL) {
    mode = TOUCH_LEFT;
  }
  if (mode != s_touch_mode || !persist_exists(PERSIST_TOUCH_MODE)) {
    persist_write_int(PERSIST_TOUCH_MODE, mode);
  }
  s_touch_mode = mode;
#ifdef HAS_TOUCH
  prv_update_touch_subscription();
#endif
}

/* ------------------------------------------------------------------------ */
/* Drawing                                                                   */
/* ------------------------------------------------------------------------ */

#ifdef PBL_COLOR
#define COLOR_ACCENT GColorCobaltBlue
#define COLOR_ACCENT_LIGHT GColorPictonBlue
#define COLOR_PRESSED GColorYellow
#define COLOR_OUTLINE GColorDarkGray
#endif

#define TEXT_MAX 96

/* True if every word of `text` fits on one line of `width` in `font`. */
static bool prv_words_fit(const char *text, GFont font, int16_t width) {
  char word[TEXT_MAX];
  const char *p = text;
  while (*p) {
    while (*p == ' ' || *p == '\n') {
      p++;
    }
    size_t len = 0;
    while (p[len] && p[len] != ' ' && p[len] != '\n') {
      len++;
    }
    if (len > 0) {
      size_t copy = len < sizeof(word) - 1 ? len : sizeof(word) - 1;
      memcpy(word, p, copy);
      word[copy] = '\0';
      GSize size = graphics_text_layout_get_content_size(word, font, GRect(0, 0, 1000, 1000),
                                                         GTextOverflowModeWordWrap, GTextAlignmentLeft);
      /* The layout engine breaks words that exactly fill the line, so keep a pixel spare. */
      if (size.w >= width) {
        return false;
      }
    }
    p += len;
  }
  return true;
}

/* Draw `text` centred in `box`, using the largest font in `font_keys` it fits in. */
static void prv_draw_fitted_text(GContext *ctx, const char *text, GRect box, GColor color,
                                 const char *const *font_keys, int font_count) {
  if (!text[0]) {
    return;
  }
  GFont font = NULL;
  GSize size = GSizeZero;
  for (int i = 0; i < font_count; i++) {
    font = fonts_get_system_font(font_keys[i]);
    size = graphics_text_layout_get_content_size(text, font, GRect(0, 0, box.size.w, 2000),
                                                 GTextOverflowModeWordWrap, GTextAlignmentCenter);
    if (size.h <= box.size.h && prv_words_fit(text, font, box.size.w)) {
      break;
    }
  }
  int16_t h = size.h < box.size.h ? size.h : box.size.h;
  /* Gothic glyphs sit low in their line box; nudge up a little to look centred. */
  GRect text_box = GRect(box.origin.x, box.origin.y + (box.size.h - h) / 2 - 3, box.size.w, h + 3);
  graphics_context_set_text_color(ctx, color);
  graphics_draw_text(ctx, text, font, text_box, GTextOverflowModeTrailingEllipsis,
                     GTextAlignmentCenter, NULL);
}

/* `outlined`: draw an outline on black keys so they read as keys. */
static void prv_draw_tile(GContext *ctx, const Slot *s, GRect r, bool outlined) {
  const int radius = 4;
  bool pressed = s->local_pressed;
  GBitmap *img = s->img;
  GRect img_rect = GRect(r.origin.x + (r.size.w - s_img_side) / 2, r.origin.y + (r.size.h - s_img_side) / 2,
                         s_img_side, s_img_side);

#ifdef PBL_COLOR
  graphics_context_set_fill_color(ctx, GColorFromHEX(s->bg));
  graphics_fill_rect(ctx, r, radius, GCornersAll);
  if (s->bg == 0 && outlined) {
    graphics_context_set_stroke_color(ctx, COLOR_OUTLINE);
    graphics_draw_round_rect(ctx, r, radius);
  }
  if (img) {
    graphics_draw_bitmap_in_rect(ctx, img, img_rect);
  }
  if (pressed) {
    graphics_context_set_stroke_color(ctx, COLOR_PRESSED);
    graphics_context_set_stroke_width(ctx, 3);
    graphics_draw_round_rect(ctx, grect_inset(r, GEdgeInsets(1)), radius);
    graphics_context_set_stroke_width(ctx, 1);
  }
#else
  /* Black & white: a key with an image or a (non-black) colour is drawn
   * filled; images are mostly dark, so they're framed in black. Pressing
   * inverts the key. */
  bool filled = (img || s->bg != 0) != pressed;
  graphics_context_set_fill_color(ctx, filled ? GColorBlack : GColorWhite);
  graphics_fill_rect(ctx, r, radius, GCornersAll);
  if (img) {
    graphics_context_set_compositing_mode(ctx, pressed ? GCompOpAssignInverted : GCompOpAssign);
    graphics_draw_bitmap_in_rect(ctx, img, img_rect);
    graphics_context_set_compositing_mode(ctx, GCompOpAssign);
  }
  if (outlined || filled) {
    graphics_context_set_stroke_color(ctx, GColorBlack);
    graphics_draw_round_rect(ctx, r, radius);
  }
#endif
}

/* Rounded "OpenDeck" badge; returns its rect. */
static GRect prv_draw_badge(GContext *ctx, GPoint origin, bool centred) {
  static const char *const text = "OpenDeck";
  GFont font = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  GSize size = graphics_text_layout_get_content_size(text, font, GRect(0, 0, 200, 20),
                                                     GTextOverflowModeFill, GTextAlignmentLeft);
  GRect pill = GRect(origin.x, origin.y, size.w + 10, 15);
  if (centred) {
    pill.origin.x -= pill.size.w / 2;
  }
  graphics_context_set_fill_color(ctx, PBL_IF_COLOR_ELSE(COLOR_ACCENT, GColorBlack));
  graphics_fill_rect(ctx, pill, 7, GCornersAll);
  graphics_context_set_text_color(ctx, GColorWhite);
  graphics_draw_text(ctx, text, font, GRect(pill.origin.x, pill.origin.y - 3, pill.size.w, 18),
                     GTextOverflowModeFill, GTextAlignmentCenter, NULL);
  return pill;
}

static void prv_draw_status_dot(GContext *ctx, GPoint dot, GColor fg) {
  graphics_context_set_fill_color(ctx, fg);
  graphics_context_set_stroke_color(ctx, fg);
  if (s_status == STATUS_CONNECTED) {
    graphics_fill_circle(ctx, dot, 3);
  } else {
    graphics_draw_circle(ctx, dot, 3);
  }
}

static void prv_draw_header(GContext *ctx, GRect bounds, GRect grid, GColor fg) {
  char clock[12];  /* "12:59 PM" in 12h mode */
  clock_copy_time_string(clock, sizeof(clock));
  GFont font = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  graphics_context_set_text_color(ctx, fg);
  /* Note: the badge changes the text colour, so draw the clock first. */
#ifdef PBL_ROUND
  /* Time above the grid, badge and connection dot below it. */
  graphics_draw_text(ctx, clock, font, GRect(0, grid.origin.y - 19, bounds.size.w, 18),
                     GTextOverflowModeFill, GTextAlignmentCenter, NULL);
  GRect pill = prv_draw_badge(ctx, GPoint(bounds.size.w / 2 - 5, grid.origin.y + grid.size.h + 3), true);
  prv_draw_status_dot(ctx, GPoint(pill.origin.x + pill.size.w + 7, pill.origin.y + pill.size.h / 2), fg);
#else
  graphics_draw_text(ctx, clock, font, GRect(bounds.size.w / 2, -2, bounds.size.w / 2 - 14, HEADER_H),
                     GTextOverflowModeFill, GTextAlignmentRight, NULL);
  prv_draw_badge(ctx, GPoint(2, 1), false);
  prv_draw_status_dot(ctx, GPoint(bounds.size.w - 7, HEADER_H / 2), fg);
#endif
}

static void prv_draw_message_box(GContext *ctx, GRect grid, const char *text, bool full) {
  static const char *const big[] = { FONT_KEY_GOTHIC_18_BOLD, FONT_KEY_GOTHIC_14_BOLD };
  static const char *const small[] = { FONT_KEY_GOTHIC_14_BOLD };
  GRect box;
  if (full) {
    box = grect_inset(grid, GEdgeInsets(PBL_IF_ROUND_ELSE(4, 8), 4));
  } else {
    /* Size the box to the text, up to most of the grid. */
    GFont font = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
    GSize need = graphics_text_layout_get_content_size(text, font, GRect(0, 0, grid.size.w - 20, 2000),
                                                       GTextOverflowModeWordWrap, GTextAlignmentCenter);
    int16_t h = need.h + 12;
    if (h < 34) h = 34;
    if (h > grid.size.h - 8) h = grid.size.h - 8;
    box = GRect(grid.origin.x + 4, grid.origin.y + grid.size.h - h - 4, grid.size.w - 8, h);
  }
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, box, 6, GCornersAll);
  graphics_context_set_stroke_color(ctx, PBL_IF_COLOR_ELSE(COLOR_ACCENT_LIGHT, GColorWhite));
  graphics_context_set_stroke_width(ctx, 2);
  graphics_draw_round_rect(ctx, grect_inset(box, GEdgeInsets(1)), 6);
  graphics_context_set_stroke_width(ctx, 1);
  if (full) {
    prv_draw_fitted_text(ctx, text, grect_inset(box, GEdgeInsets(6)), GColorWhite, big, ARRAY_LENGTH(big));
  } else {
    prv_draw_fitted_text(ctx, text, grect_inset(box, GEdgeInsets(3, 6)), GColorWhite, small, ARRAY_LENGTH(small));
  }
}

static void prv_canvas_update(Layer *layer, GContext *ctx) {
  GRect bounds = layer_get_bounds(layer);
  GRect grid = prv_grid_rect(bounds);
  GColor bg = PBL_IF_COLOR_ELSE(GColorBlack, GColorWhite);
  GColor fg = PBL_IF_COLOR_ELSE(GColorWhite, GColorBlack);
  graphics_context_set_fill_color(ctx, bg);
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);

  prv_draw_header(ctx, bounds, grid, fg);

  if (s_status == STATUS_UNCONFIGURED) {
    prv_draw_message_box(ctx, grid, s_status_text, true);
    return;
  }

  for (int row = 0; row < NUM_ROWS; row++) {
    for (int col = 0; col < NUM_COLS; col++) {
      int slot = row * NUM_COLS + col;
      const Slot *s = &s_slots[slot];
      bool outlined = true;
      if (col == COL_INFO) {
        /* The info column is for display unless touch is on for it. */
#ifdef HAS_TOUCH
        outlined = s_touch_subscribed && prv_touchable(slot);
#else
        outlined = false;
#endif
        if (!outlined && s->bg == 0 && !s->img && !s->local_pressed) {
          continue;
        }
      }
      prv_draw_tile(ctx, s, prv_tile_rect(grid, row, col), outlined);
    }
  }

  if (s_status != STATUS_CONNECTED) {
    prv_draw_message_box(ctx, grid, s_status_text, false);
  } else if (s_toast[0]) {
    prv_draw_message_box(ctx, grid, s_toast, false);
  }
}

/* ------------------------------------------------------------------------ */
/* App lifecycle                                                             */
/* ------------------------------------------------------------------------ */

/* Let go of everything held, e.g. when a notification steals the buttons
 * mid-hold and the matching button-up will never arrive. */
static void prv_release_all(void) {
  for (int row = 0; row < NUM_ROWS; row++) {
    if (s_hold_active[row]) {
      s_hold_active[row] = false;
      prv_release_slot(row * NUM_COLS + COL_HOLD);
    }
  }
#ifdef HAS_TOUCH
  if (s_touch_slot >= 0 && s_touch_held) {
    prv_release_slot(s_touch_slot);
  }
  s_touch_slot = -1;
  s_touch_held = false;
#endif
}

static void prv_will_focus(bool in_focus) {
  if (!in_focus) {
    prv_release_all();
  }
}

static bool prv_ready_queued(void) {
  for (int i = 0; i < s_queue_len; i++) {
    if (s_queue[(s_queue_head + i) % OUTBOX_QUEUE].button == EVENT_READY) {
      return true;
    }
  }
  return false;
}

/* Ask the phone to resend everything, and keep asking until it answers
 * (a request it acknowledged can still be lost if its JS wasn't running). */
static void prv_sync_check(void *data) {
  s_sync_timer = NULL;
  if (!s_awaiting_sync || !connection_service_peek_pebble_app_connection()) {
    return;
  }
  if (!prv_ready_queued()) {
    prv_enqueue(EVENT_READY, READY_RESYNC);
  }
  s_sync_timer = app_timer_register(SYNC_RETRY_MS, prv_sync_check, NULL);
}

static void prv_request_sync(void) {
  s_awaiting_sync = true;
  if (s_sync_timer) {
    app_timer_cancel(s_sync_timer);
    s_sync_timer = NULL;
  }
  prv_enqueue(EVENT_READY, READY_RESYNC);
  s_sync_timer = app_timer_register(SYNC_RETRY_MS, prv_sync_check, NULL);
}

static void prv_phone_connection(bool connected) {
  if (connected) {
    /* Ask the phone to resend its status and keys (and release anything
     * still held). Until it answers, show it as reconnecting. */
    s_status = STATUS_CONNECTING;
    strncpy(s_status_text, "Phone reconnected, syncing...", sizeof(s_status_text) - 1);
    prv_request_sync();
  } else {
    prv_release_all();
    s_status = STATUS_ERROR;
    strncpy(s_status_text, "Phone disconnected", sizeof(s_status_text) - 1);
  }
  prv_redraw();
}

static void prv_tick(struct tm *tick_time, TimeUnits changed) {
  prv_redraw();
}

static void prv_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  s_canvas = layer_create(layer_get_bounds(root));
  layer_set_update_proc(s_canvas, prv_canvas_update);
  layer_add_child(root, s_canvas);
}

static void prv_window_unload(Window *window) {
  layer_destroy(s_canvas);
  s_canvas = NULL;
}

static void prv_init(void) {
  s_window = window_create();
  window_set_click_config_provider(s_window, prv_click_config);
  window_set_window_handlers(s_window, (WindowHandlers){
    .load = prv_window_load,
    .unload = prv_window_unload,
  });
  window_stack_push(s_window, true);

  if (persist_exists(PERSIST_TOUCH_MODE)) {
    s_touch_mode = (TouchMode)persist_read_int(PERSIST_TOUCH_MODE);
  }
#ifdef HAS_TOUCH
  prv_update_touch_subscription();
#endif

  app_message_register_inbox_received(prv_inbox_received);
  app_message_register_inbox_dropped(prv_inbox_dropped);
  app_message_register_outbox_sent(prv_outbox_sent);
  app_message_register_outbox_failed(prv_outbox_failed);
  /* Button images are a square fitting inside a tile, one per message. */
  GRect tile = prv_tile_rect(prv_grid_rect(layer_get_bounds(window_get_root_layer(s_window))), 0, 0);
  int16_t side = (tile.size.w < tile.size.h ? tile.size.w : tile.size.h) - 2;
  uint32_t img_bytes = (uint32_t)IMG_ROW_BYTES(side) * side;
  uint32_t inbox = 384;
  if (side > 0 && img_bytes + 64 <= app_message_inbox_size_maximum()) {
    s_img_side = side;
    s_img_bytes = img_bytes;
    if (img_bytes + 64 > inbox) {
      inbox = img_bytes + 64;
    }
  }
  app_message_open(inbox, 64);

  tick_timer_service_subscribe(MINUTE_UNIT, prv_tick);
  app_focus_service_subscribe_handlers((AppFocusHandlers){ .will_focus = prv_will_focus });
  connection_service_subscribe((ConnectionHandlers){ .pebble_app_connection_handler = prv_phone_connection });
  if (!connection_service_peek_pebble_app_connection()) {
    prv_phone_connection(false);
  } else {
    /* Tell the phone what this watch can show (it also asks, in case this
     * goes out before its JS is running). */
    prv_request_sync();
  }
}

static void prv_deinit(void) {
  for (int i = 0; i < NUM_SLOTS; i++) {
    prv_free_image(&s_slots[i]);
  }
  tick_timer_service_unsubscribe();
  app_focus_service_unsubscribe();
  connection_service_unsubscribe();
#ifdef HAS_TOUCH
  if (s_touch_subscribed) {
    touch_service_unsubscribe();
  }
#endif
  window_destroy(s_window);
}

int main(void) {
  prv_init();
  app_event_loop();
  prv_deinit();
}
