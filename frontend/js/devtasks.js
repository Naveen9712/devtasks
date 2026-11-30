/*!
 * DevTasks frontend v1.1.0 (headless)
 * Vanilla ES2017+, no dependencies. A static site (e.g. on Render) that talks
 * to the WordPress REST API (namespace devtasks/v1) on another domain, signed
 * in with a WordPress Application Password (HTTP Basic auth over HTTPS).
 *
 * Modules (all inside one IIFE, nothing leaks to window):
 *   Store      – namespaced localStorage
 *   Clock      – "now" in the WordPress site timezone + date math
 *   Fmt        – friendly date/time labels
 *   Auth       – sign-in with an Application Password, stored per device
 *   Api        – fetch wrapper, auth header, error handling
 *   Tasks      – filtering, sorting, counting (pure functions over state)
 *   View       – rendering of stats, nav, list, empty states
 *   Modal/TaskForm/Confirm/Settings/Menu/Toast – UI components
 *   Reminders  – in-app + Notifications API reminders with de-duplication
 *   Drag       – pointer-based drag & drop ordering (persisted)
 *   Theme, Shortcuts, App (boot)
 */
(function () {
  'use strict';

  const root = document.getElementById('dt-root');
  if (!root || root.dataset.dtBooted) return;
  root.dataset.dtBooted = '1';

  /* ======================================================================
   * Config
   * ==================================================================== */
  const USER_CFG = window.DEVTASKS_CONFIG || {};
  const WP_URL = String(USER_CFG.wordpressUrl || '').trim().replace(/\/+$/, '');
  const CFG = {
    wordpressUrl: WP_URL,
    restUrl: String(USER_CFG.restUrl || '').trim() || (WP_URL ? WP_URL + '/wp-json/devtasks/v1/' : ''),
    theme: USER_CFG.defaultTheme || 'dark',
    fullscreen: true,
    version: '1.1.0',
    user: { name: '' },
    site: { timezone: '', gmtOffset: 0, startOfWeek: 1, timeFormat: 'g:i a' },
  };

  /* ======================================================================
   * Small helpers
   * ==================================================================== */
  const $ = (sel, ctx) => (ctx || root).querySelector(sel);
  const $$ = (sel, ctx) => Array.from((ctx || root).querySelectorAll(sel));
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);
  const pad = (n) => String(n).padStart(2, '0');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const debounce = (fn, ms) => {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  };
  const isTyping = (el) => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  const keyOf = (id) => (/^\d+$/.test(String(id)) ? Number(id) : String(id));
  /** Newest first: temporary (string) IDs, then higher numeric IDs. */
  const idDesc = (a, b) => {
    const sa = typeof a.id === 'string';
    const sb = typeof b.id === 'string';
    if (sa !== sb) return sa ? -1 : 1;
    return sa ? String(b.id).localeCompare(String(a.id)) : b.id - a.id;
  };

  class ApiError extends Error {
    constructor(message, status, code) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }

  /* ======================================================================
   * Store — namespaced localStorage (fails silently in private modes)
   * ==================================================================== */
  const Store = {
    get(key, fallback) {
      try {
        const v = window.localStorage.getItem('devtasks:' + key);
        return v === null ? fallback : JSON.parse(v);
      } catch (e) { return fallback; }
    },
    set(key, value) {
      try { window.localStorage.setItem('devtasks:' + key, JSON.stringify(value)); } catch (e) { /* storage unavailable */ }
    },
  };

  /* ======================================================================
   * Clock — all task dates are "wall clock" values in the WordPress site
   * timezone. We represent them as pseudo-UTC milliseconds so comparisons
   * never depend on the browser's own timezone.
   * ==================================================================== */
  const Clock = {
    fmt: null,
    offsetMin: 0,
    init() {
      const tz = String(CFG.site.timezone || '');
      const m = tz.match(/^([+-])(\d{1,2}):?(\d{2})$/);
      this.fmt = null;
      this.offsetMin = Number(CFG.site.gmtOffset) || 0;
      if (m) {
        this.offsetMin = (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
      } else if (tz) {
        try {
          this.fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit',
          });
        } catch (e) { this.fmt = null; }
      }
    },
    now() {
      const d = new Date();
      let y, mo, da, h, mi, s;
      if (this.fmt) {
        const p = {};
        this.fmt.formatToParts(d).forEach((part) => { p[part.type] = part.value; });
        y = +p.year; mo = +p.month; da = +p.day; h = +p.hour % 24; mi = +p.minute; s = +p.second;
      } else {
        const t = new Date(d.getTime() + this.offsetMin * 60000);
        y = t.getUTCFullYear(); mo = t.getUTCMonth() + 1; da = t.getUTCDate();
        h = t.getUTCHours(); mi = t.getUTCMinutes(); s = t.getUTCSeconds();
      }
      const ms = Date.UTC(y, mo - 1, da, h, mi, s);
      return { ms, date: `${y}-${pad(mo)}-${pad(da)}`, time: `${pad(h)}:${pad(mi)}`, hour: h, year: y, weekday: new Date(ms).getUTCDay() };
    },
    wall(date, time) {
      if (!date) return null;
      const [y, mo, d] = String(date).split('-').map(Number);
      const [h, mi, s] = String(time || '00:00').split(':').map(Number);
      return Date.UTC(y, mo - 1, d, h || 0, mi || 0, s || 0);
    },
    parse(dt) {
      if (!dt) return null;
      const [d, t] = String(dt).split(/[ T]/);
      return this.wall(d, t);
    },
    toDate(ms) {
      const d = new Date(ms);
      return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    },
    toTime(ms) {
      const d = new Date(ms);
      return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
    },
    addDays(date, n) { return this.toDate(this.wall(date) + n * 86400000); },
    diffDays(from, to) { return Math.round((this.wall(to) - this.wall(from)) / 86400000); },
    nextWeekStart(now) {
      const start = Number(CFG.site.startOfWeek) || 0;
      const diff = (start - now.weekday + 7) % 7;
      return this.addDays(now.date, diff === 0 ? 7 : diff);
    },
    mysqlNow() {
      const n = this.now();
      return `${n.date} ${n.time}:00`;
    },
  };

  /* ======================================================================
   * Fmt — friendly labels ("Today, 6:00 PM", "Tomorrow", "Dec 5")
   * ==================================================================== */
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  const Fmt = {
    use24h() { return /[HG]/.test(String(CFG.site.timeFormat || '')); },
    time(hhmm) {
      if (!hhmm) return '';
      const [h, m] = String(hhmm).split(':').map(Number);
      if (this.use24h()) return `${pad(h)}:${pad(m)}`;
      return `${h % 12 || 12}:${pad(m)} ${h >= 12 ? 'PM' : 'AM'}`;
    },
    dateShort(date, now) {
      const [y, m, d] = date.split('-').map(Number);
      return `${MONTHS[m - 1]} ${d}${y !== now.year ? ', ' + y : ''}`;
    },
    day(date, now) {
      const diff = Clock.diffDays(now.date, date);
      if (diff === 0) return 'Today';
      if (diff === 1) return 'Tomorrow';
      if (diff === -1) return 'Yesterday';
      if (diff > 1 && diff < 7) return DAYS[new Date(Clock.wall(date)).getUTCDay()];
      return this.dateShort(date, now);
    },
    due(date, time, now) {
      if (!date) return '';
      const label = this.day(date, now);
      return time ? `${label}, ${this.time(time)}` : label;
    },
    dateTime(mysql, now) {
      if (!mysql) return '';
      const [d, t] = String(mysql).split(/[ T]/);
      return this.due(d, (t || '').slice(0, 5), now);
    },
    relative(ms, now) {
      const mins = Math.round((ms - now.ms) / 60000);
      const abs = Math.abs(mins);
      let txt;
      if (abs < 1) return 'now';
      if (abs < 60) txt = `${abs} min`;
      else if (abs < 1440) txt = `${Math.round(abs / 60)}h`;
      else txt = `${Math.round(abs / 1440)}d`;
      return mins > 0 ? `in ${txt}` : `${txt} ago`;
    },
    headerDate(now) {
      const [y, m, d] = now.date.split('-').map(Number);
      return `${DAYS_LONG[now.weekday]}, ${MONTHS_LONG[m - 1]} ${d}, ${y}`;
    },
    greeting(now) {
      const h = now.hour;
      if (h < 5) return 'Working late';
      if (h < 12) return 'Good morning';
      if (h < 17) return 'Good afternoon';
      return 'Good evening';
    },
  };

  /* ======================================================================
   * Api — REST client
   * ==================================================================== */
  const Api = (() => {
    let override = !!Store.get('methodOverride', false);

    function url(path, query) {
      const base = String(CFG.restUrl || '').replace(/\/?$/, '/');
      const u = new URL(base + String(path).replace(/^\//, ''), window.location.href);
      if (query) {
        Object.keys(query).forEach((k) => {
          const v = query[k];
          if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
        });
      }
      return u.toString();
    }

    /**
     * @param {string} method
     * @param {string} path  relative to the devtasks/v1 base
     * @param {{body?:any, query?:object, auth?:string|null, silentAuth?:boolean}} [opts]
     *   auth: override the stored token (used while signing in); null = no auth header.
     */
    async function request(method, path, opts) {
      const o = opts || {};
      const headers = { Accept: 'application/json' };
      const token = o.auth !== undefined ? o.auth : Auth.token();
      if (token) headers.Authorization = 'Basic ' + token;
      let sendMethod = method;
      if (override && /^(PUT|PATCH|DELETE)$/.test(method)) {
        headers['X-HTTP-Method-Override'] = method;
        sendMethod = 'POST';
      }
      // credentials: 'omit' — never send cookies cross-site; the header is the only auth.
      const init = { method: sendMethod, headers, credentials: 'omit', cache: 'no-store', mode: 'cors' };
      if (o.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(o.body);
      }

      let res;
      try {
        res = await fetch(url(path, o.query), init);
      } catch (e) {
        throw new ApiError(`Can't reach ${CFG.wordpressUrl || 'the WordPress site'}. Check your connection, the URL in config.js, and that this site is allowed in DEVTASKS_ALLOWED_ORIGINS.`, 0, 'network');
      }
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }

      if (res.ok) return data || {};

      // Some hosts/firewalls block PUT/DELETE: fall back to POST + override header once.
      if (!override && sendMethod !== 'POST' && sendMethod !== 'GET' && (res.status === 405 || res.status === 501 || (res.status === 403 && !data))) {
        override = true;
        Store.set('methodOverride', true);
        return request(method, path, opts);
      }

      const code = (data && data.code) || '';
      const message = (data && data.message) ? String(data.message).replace(/<[^>]*>/g, '') : `Request failed (${res.status}).`;
      if (res.status === 401 && !o.silentAuth && o.auth === undefined) {
        Auth.expired('Your sign-in is no longer valid. The Application Password may have been revoked. Please sign in again.');
      }
      throw new ApiError(message, res.status, code);
    }

    return {
      ping: (auth) => request('GET', 'ping', { auth: auth || null }),
      me: (auth) => request('GET', 'me', auth !== undefined ? { auth, silentAuth: true } : {}),
      list: () => request('GET', 'tasks', { query: { status: 'all' } }),
      search: (q) => request('GET', 'tasks/search', { query: { q } }),
      create: (data) => request('POST', 'tasks', { body: data }),
      update: (id, data) => request('PUT', `tasks/${id}`, { body: data }),
      remove: (id) => request('DELETE', `tasks/${id}`),
      complete: (id) => request('POST', `tasks/${id}/complete`),
      undo: (id) => request('POST', `tasks/${id}/undo`),
      snooze: (id, preset, minutes) => request('POST', `tasks/${id}/snooze`, { body: { preset, minutes } }),
      notified: (id) => request('POST', `tasks/${id}/notified`),
      reorder: (ids) => request('POST', 'tasks/reorder', { body: { ids } }),
      categories: () => request('GET', 'categories'),
      saveCategories: (categories) => request('PUT', 'categories', { body: { categories } }),
      settings: () => request('GET', 'settings'),
      saveSettings: (s) => request('PUT', 'settings', { body: s }),
    };
  })();

  /* ======================================================================
   * Auth — WordPress Application Password (HTTP Basic over HTTPS).
   * Stored in localStorage ("keep me signed in") or sessionStorage.
   * Revoke it any time in WordPress → Users → Profile → Application Passwords.
   * ==================================================================== */
  const Auth = {
    KEY: 'devtasks:auth',
    cache: null,

    read() {
      if (this.cache) return this.cache;
      for (const store of [window.sessionStorage, window.localStorage]) {
        try {
          const raw = store.getItem(this.KEY);
          if (raw) {
            const v = JSON.parse(raw);
            if (v && v.token && v.site === CFG.restUrl) { this.cache = v; return v; }
          }
        } catch (e) { /* storage unavailable */ }
      }
      return null;
    },
    token() { const v = this.read(); return v ? v.token : ''; },
    user() { const v = this.read(); return v ? v.user : ''; },

    encode(user, pass) {
      // UTF-8 safe base64 for "user:password".
      const bytes = new TextEncoder().encode(`${user}:${pass}`);
      let bin = '';
      bytes.forEach((b) => { bin += String.fromCharCode(b); });
      return btoa(bin);
    },

    save(user, token, remember) {
      this.clear();
      this.cache = { user, token, site: CFG.restUrl };
      try { (remember ? window.localStorage : window.sessionStorage).setItem(this.KEY, JSON.stringify(this.cache)); } catch (e) { /* memory only */ }
      Store.set('lastUser', user);
    },

    clear() {
      this.cache = null;
      try { window.localStorage.removeItem(this.KEY); } catch (e) { /* ignore */ }
      try { window.sessionStorage.removeItem(this.KEY); } catch (e) { /* ignore */ }
    },

    /** Explain why sign-in failed, using the public /ping endpoint. */
    async diagnose(err, token) {
      if (err.code === 'network') return err.message;
      if (err.code === 'rest_no_route' || err.status === 404) return 'The DevTasks API was not found on this site. Make sure the "DevTasks API" snippet is active (Run snippet everywhere), then try again.';
      if (err.code === 'devtasks_origin_not_allowed') return `This site (${window.location.origin}) is not in DEVTASKS_ALLOWED_ORIGINS in the WordPress snippet.`;
      if (/incorrect_password|invalid_username|invalid_email/.test(err.code)) return 'Wrong username or Application Password. Use the generated Application Password, not your normal WordPress password.';
      if (/application_passwords_disabled/.test(err.code)) return 'Application Passwords are disabled for this user or site.';
      if (err.code === 'devtasks_forbidden') return err.message;
      let ping = null;
      try { ping = await Api.ping(token); } catch (e) { /* fall through */ }
      if (ping && !ping.app_passwords) return 'Application Passwords are not available on this site. They need HTTPS, and some security plugins (e.g. Wordfence) switch them off. Enable them and try again.';
      if (ping && ping.authorization_header) return 'Wrong username or Application Password. Use the generated Application Password (24 characters), not your normal WordPress password.';
      if (ping && ping.app_passwords) {
        return 'WordPress did not receive your sign-in details: the web server is removing the Authorization header.\nAdd this line to the top of WordPress\'s .htaccess file, then try again:\nRewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]';
      }
      return err.message || 'Sign-in failed.';
    },

    show(state, message) {
      root.dataset.dtAuth = state;
      const form = $('#dt-auth-form');
      $('#dt-auth-site').textContent = CFG.wordpressUrl ? CFG.wordpressUrl.replace(/^https?:\/\//, '') : 'your WordPress site';
      $('#dt-auth-profile-link').href = CFG.wordpressUrl ? `${CFG.wordpressUrl}/wp-admin/profile.php#application-passwords-section` : '#';
      const err = $('#dt-auth-error');
      err.textContent = message || '';
      err.hidden = !message;
      if (state === 'signed-out') {
        if (!form.elements.username.value) form.elements.username.value = Store.get('lastUser', '');
        setTimeout(() => (form.elements.username.value ? form.elements.app_password : form.elements.username).focus(), 30);
      }
    },

    async submit(e) {
      e.preventDefault();
      const f = $('#dt-auth-form').elements;
      const user = f.username.value.trim();
      const pass = f.app_password.value.trim();
      if (!user || !pass) { this.show('signed-out', 'Enter your WordPress username and Application Password.'); return; }
      const btn = $('#dt-auth-submit');
      btn.classList.add('is-loading');
      btn.disabled = true;
      const token = this.encode(user, pass);
      try {
        const me = await Api.me(token);
        this.save(user, token, f.remember.checked);
        f.app_password.value = '';
        await App.start(me);
      } catch (err) {
        this.show('signed-out', await this.diagnose(err, token));
      } finally {
        btn.classList.remove('is-loading');
        btn.disabled = false;
      }
    },

    expired(message) {
      if (root.dataset.dtAuth !== 'signed-in') return;
      this.clear();
      App.stop();
      Modal.stack.slice().reverse().forEach((m) => Modal.close(m.el));
      this.show('signed-out', message);
    },

    signOut() {
      this.clear();
      App.stop();
      Modal.stack.slice().reverse().forEach((m) => Modal.close(m.el));
      this.show('signed-out', '');
      Toast.show('Signed out');
    },
  };

  /* ======================================================================
   * State
   * ==================================================================== */
  const VIEWS = {
    all: 'All Tasks', inbox: 'Inbox', today: 'Today', upcoming: 'Upcoming',
    overdue: 'Overdue', nodate: 'No Date', favorites: 'Favorites', completed: 'Completed',
  };
  const PRIO = { high: 3, medium: 2, low: 1 };
  const REC_LABEL = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };

  const state = {
    tasks: new Map(),
    categories: [],
    completedTotal: 0,
    view: VIEWS[Store.get('view', 'all')] ? Store.get('view', 'all') : 'all',
    category: '',
    priority: '',
    search: '',
    sort: Store.get('sort', 'smart') === 'manual' ? 'manual' : 'smart',
    loaded: false,
    lastLoad: 0,
    tempSeq: 0,
  };

  const getTask = (id) => state.tasks.get(keyOf(id));
  const upsert = (task) => { if (task && task.id != null) state.tasks.set(task.id, task); };
  const catMap = () => new Map(state.categories.map((c) => [c.slug, c]));

  /* ======================================================================
   * Tasks — pure helpers
   * ==================================================================== */
  const Tasks = {
    isOverdue(t, now) {
      if (t.is_completed || !t.due_date) return false;
      if (t.due_time) return Clock.wall(t.due_date, t.due_time) < now.ms;
      return t.due_date < now.date;
    },
    isSoon(t, now) {
      if (t.is_completed || !t.due_date || !t.due_time) return false;
      const diff = Clock.wall(t.due_date, t.due_time) - now.ms;
      return diff >= 0 && diff <= 60 * 60000;
    },
    dueMs(t) { return Clock.wall(t.due_date, t.due_time || '23:59:59'); },
    bucket(t, now) {
      if (t.is_completed) return 'done';
      if (!t.due_date) return 'nodate';
      if (this.isOverdue(t, now)) return 'overdue';
      if (t.due_date === now.date) return 'today';
      return 'upcoming';
    },
    inView(t, view, now) {
      switch (view) {
        case 'completed': return !!t.is_completed;
        case 'inbox': return !t.is_completed && !t.due_date && !t.category;
        case 'today': return !t.is_completed && t.due_date === now.date;
        case 'upcoming': return !t.is_completed && !!t.due_date && t.due_date > now.date;
        case 'overdue': return this.isOverdue(t, now);
        case 'nodate': return !t.is_completed && !t.due_date;
        case 'favorites': return !t.is_completed && !!t.is_favorite;
        default: return !t.is_completed; // all
      }
    },
    matches(t) {
      if (state.category && t.category !== state.category) return false;
      if (state.priority && t.priority !== state.priority) return false;
      if (state.search) {
        const q = state.search.toLowerCase();
        if (String(t.title).toLowerCase().indexOf(q) === -1 && String(t.notes || '').toLowerCase().indexOf(q) === -1) return false;
      }
      return true;
    },
    counts(now) {
      const c = { all: 0, inbox: 0, today: 0, upcoming: 0, overdue: 0, nodate: 0, favorites: 0, completed: state.completedTotal, cats: {} };
      state.tasks.forEach((t) => {
        if (t.is_completed) return;
        c.all++;
        if (!t.due_date) { c.nodate++; if (!t.category) c.inbox++; }
        if (t.due_date === now.date) c.today++;
        if (t.due_date && t.due_date > now.date) c.upcoming++;
        if (this.isOverdue(t, now)) c.overdue++;
        if (t.is_favorite) c.favorites++;
        if (t.category) c.cats[t.category] = (c.cats[t.category] || 0) + 1;
      });
      return c;
    },
    compare(now) {
      const order = { overdue: 0, today: 1, upcoming: 2, nodate: 3, done: 4 };
      if (state.sort === 'manual' && state.view !== 'completed') {
        return (a, b) => (a.sort_order - b.sort_order) || idDesc(a, b);
      }
      return (a, b) => {
        const ba = this.bucket(a, now);
        const bb = this.bucket(b, now);
        if (ba !== bb) return order[ba] - order[bb];
        if (ba === 'done') return (Clock.parse(b.completed_at) || 0) - (Clock.parse(a.completed_at) || 0) || idDesc(a, b);
        if (ba !== 'nodate') {
          const d = this.dueMs(a) - this.dueMs(b);
          if (d) return d;
        }
        return (PRIO[b.priority] - PRIO[a.priority]) || (a.sort_order - b.sort_order) || idDesc(a, b);
      };
    },
    visible(now) {
      const out = [];
      state.tasks.forEach((t) => { if (this.inView(t, state.view, now) && this.matches(t)) out.push(t); });
      return out.sort(this.compare(now));
    },
    /** Group label for smart-sorted lists. */
    groupOf(t, now) {
      if (state.sort === 'manual' && state.view !== 'completed') return null;
      if (state.view === 'all') {
        return { overdue: 'Overdue', today: 'Today', upcoming: 'Upcoming', nodate: 'No date' }[this.bucket(t, now)];
      }
      if (state.view === 'upcoming') return Fmt.day(t.due_date, now);
      if (state.view === 'completed') return t.completed_at ? Fmt.day(String(t.completed_at).slice(0, 10), now) : 'Earlier';
      return null;
    },
  };

  /* ======================================================================
   * Icons (inline SVG strings)
   * ==================================================================== */
  const svg = (path, size) => `<svg viewBox="0 0 24 24" width="${size || 16}" height="${size || 16}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  const I = {
    check: svg('<path d="M20 6 9 17l-5-5"/>', 12),
    star: svg('<path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>'),
    more: svg('<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>'),
    clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    cal: svg('<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>'),
    repeat: svg('<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>'),
    bell: svg('<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>'),
    snooze: svg('<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2M5 3 2 6M22 6l-3-3"/>'),
    edit: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
    note: svg('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M16 13H8M16 17H8"/>'),
    trash: svg('<path d="M3 6h18M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>'),
    done: svg('<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="M22 4 12 14.01l-3-3"/>'),
    undo: svg('<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-15-6.7L3 13"/>'),
    flag: svg('<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1zM4 22v-7"/>'),
    grip: '<svg viewBox="0 0 10 16" width="10" height="16" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="1.3"/><circle cx="7" cy="3" r="1.3"/><circle cx="3" cy="8" r="1.3"/><circle cx="7" cy="8" r="1.3"/><circle cx="3" cy="13" r="1.3"/><circle cx="7" cy="13" r="1.3"/></svg>',
    x: svg('<path d="M18 6 6 18M6 6l12 12"/>', 14),
  };

  /* ======================================================================
   * Toast
   * ==================================================================== */
  const Toast = {
    el: $('#dt-toasts'),
    show(message, opts) {
      const o = Object.assign({ type: 'info', duration: 4200, action: null }, opts || {});
      const t = document.createElement('div');
      t.className = `dt-toast dt-toast--${o.type}`;
      t.setAttribute('role', o.type === 'error' ? 'alert' : 'status');
      t.innerHTML = `<span class="dt-toast__dot" aria-hidden="true"></span><span class="dt-toast__msg">${esc(message)}</span>`
        + (o.action ? `<button type="button" class="dt-toast__action">${esc(o.action.label)}</button>` : '')
        + `<button type="button" class="dt-toast__close" aria-label="Dismiss">${I.x}</button>`;
      const close = () => {
        if (!t.isConnected) return;
        t.classList.add('is-leaving');
        setTimeout(() => t.remove(), 220);
      };
      if (o.action) {
        t.querySelector('.dt-toast__action').addEventListener('click', () => { close(); o.action.fn(); });
      }
      t.querySelector('.dt-toast__close').addEventListener('click', close);
      this.el.appendChild(t);
      while (this.el.children.length > 4) this.el.firstElementChild.remove();
      setTimeout(close, o.type === 'error' ? Math.max(o.duration, 6500) : o.duration);
      return close;
    },
    success(m, o) { return this.show(m, Object.assign({ type: 'success' }, o)); },
    error(m, o) { return this.show(m, Object.assign({ type: 'error' }, o)); },
  };

  /* ======================================================================
   * Modal manager (stack, focus restore, focus trap)
   * ==================================================================== */
  const Modal = {
    stack: [],
    open(el, focusSel) {
      if (!el.hidden) return;
      Menu.close();
      el.hidden = false;
      this.stack.push({ el, opener: document.activeElement });
      const target = (focusSel && $(focusSel, el)) || $('input:not([type=hidden]):not([disabled]), select, textarea, button.dt-btn--primary', el);
      setTimeout(() => { if (target) target.focus({ preventScroll: true }); }, 30);
    },
    close(el) {
      const idx = el ? this.stack.findIndex((s) => s.el === el) : this.stack.length - 1;
      if (idx < 0) return;
      const [entry] = this.stack.splice(idx, 1);
      entry.el.hidden = true;
      if (entry.el.__onClose) entry.el.__onClose();
      if (entry.opener && entry.opener.isConnected && typeof entry.opener.focus === 'function') entry.opener.focus({ preventScroll: true });
    },
    top() { return this.stack.length ? this.stack[this.stack.length - 1].el : null; },
    trap(e) {
      const el = this.top();
      if (!el) return;
      const f = $$('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', el)
        .filter((n) => n.offsetParent !== null);
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      else if (!el.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    },
  };

  /* ======================================================================
   * Confirm dialog — resolves true/false
   * ==================================================================== */
  const Confirm = {
    el: $('#dt-confirm-modal'),
    ask({ title, text, ok }) {
      return new Promise((resolve) => {
        $('#dt-confirm-title', this.el).textContent = title || 'Are you sure?';
        $('#dt-confirm-text', this.el).textContent = text || '';
        const btn = $('#dt-confirm-ok', this.el);
        btn.textContent = ok || 'Delete';
        let answered = false;
        const onOk = () => { answered = true; Modal.close(this.el); };
        btn.addEventListener('click', onOk, { once: true });
        this.el.__onClose = () => { btn.removeEventListener('click', onOk); this.el.__onClose = null; resolve(answered); };
        Modal.open(this.el, '#dt-confirm-ok');
      });
    },
  };

  /* ======================================================================
   * Category selects
   * ==================================================================== */
  function fillCategorySelects() {
    const opts = state.categories.map((c) => `<option value="${esc(c.slug)}">${esc(c.name)}</option>`).join('');
    $$('[data-category-select]').forEach((sel) => {
      const v = sel.value;
      sel.innerHTML = '<option value="">No category</option>' + opts;
      sel.value = state.categories.some((c) => c.slug === v) ? v : '';
    });
    const filter = $('#dt-filter-category');
    filter.innerHTML = '<option value="">All categories</option>' + opts;
    filter.value = state.category;
  }

  /** Disable time/repeat inputs until a date exists (no auto-assigned dates). */
  function syncDateDependents(scope) {
    const date = $('[name="due_date"]', scope);
    const time = $('[name="due_time"]', scope);
    const rec = $('[name="recurrence"]', scope);
    const has = !!(date && date.value);
    if (time) { time.disabled = !has; if (!has) time.value = ''; }
    if (rec) { rec.disabled = !has; if (!has) rec.value = ''; }
  }

  /* ======================================================================
   * View — rendering
   * ==================================================================== */
  const View = {
    list: $('#dt-list'),
    lastStats: {},

    render() {
      const now = Clock.now();
      const counts = Tasks.counts(now);
      this.header(now);
      this.stats(counts);
      this.nav(counts);
      this.categoryNav(counts);
      this.toolbar();
      this.tasks(now);
      Reminders.renderPill(now);
    },

    header(now) {
      $('#dt-date').textContent = Fmt.headerDate(now);
      const name = CFG.user && CFG.user.name ? `, ${CFG.user.name}` : '';
      $('#dt-greeting').textContent = Fmt.greeting(now) + name;
    },

    stats(c) {
      ['today', 'upcoming', 'overdue', 'completed'].forEach((k) => {
        const el = $(`[data-stat="${k}"]`);
        const v = state.loaded ? String(c[k]) : '–';
        if (el.textContent !== v) {
          el.textContent = v;
          if (this.lastStats[k] !== undefined) {
            el.classList.remove('is-bump');
            void el.offsetWidth; // restart animation
            el.classList.add('is-bump');
          }
          this.lastStats[k] = v;
        }
      });
      $('.dt-stat--overdue').classList.toggle('has-items', c.overdue > 0);
      $$('.dt-stat').forEach((s) => s.classList.toggle('is-active', s.dataset.view === state.view));
    },

    nav(c) {
      $$('.dt-nav__item[data-view]').forEach((b) => {
        const active = b.dataset.view === state.view;
        b.classList.toggle('is-active', active);
        if (active) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
      });
      $$('[data-count]').forEach((el) => {
        const v = c[el.dataset.count];
        el.textContent = state.loaded && v ? String(v) : '';
      });
    },

    categoryNav(c) {
      const html = state.categories.map((cat) => {
        const n = c.cats[cat.slug] || 0;
        return `<button type="button" class="dt-nav__item${state.category === cat.slug ? ' is-active' : ''}" data-cat-filter="${esc(cat.slug)}" aria-pressed="${state.category === cat.slug}">`
          + `<span class="dt-nav__dot" style="background:${esc(cat.color)}"></span><span class="dt-nav__label">${esc(cat.name)}</span>`
          + `<span class="dt-nav__count">${n || ''}</span></button>`;
      }).join('');
      const nav = $('#dt-category-nav');
      if (nav.innerHTML !== html) nav.innerHTML = html;
    },

    toolbar() {
      $('#dt-view-title').textContent = VIEWS[state.view];
      $$('[data-priority]').forEach((b) => {
        const on = b.dataset.priority === state.priority;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', String(on));
      });
      $('#dt-filter-category').value = state.category;
      const sortBtn = $('#dt-sort-toggle');
      $('#dt-sort-label').textContent = state.sort === 'manual' ? 'Manual order' : 'Smart sort';
      sortBtn.classList.toggle('is-on', state.sort === 'manual');
      sortBtn.disabled = state.view === 'completed';

      // Active filter chips
      const chips = [];
      const cat = catMap().get(state.category);
      if (state.search) chips.push(`<span class="dt-filter-chip">Search: “${esc(state.search)}”<button type="button" data-clear-filter="search" aria-label="Clear search">${I.x}</button></span>`);
      if (cat) chips.push(`<span class="dt-filter-chip">Category: ${esc(cat.name)}<button type="button" data-clear-filter="category" aria-label="Clear category filter">${I.x}</button></span>`);
      if (state.priority) chips.push(`<span class="dt-filter-chip">Priority: ${esc(state.priority)}<button type="button" data-clear-filter="priority" aria-label="Clear priority filter">${I.x}</button></span>`);
      if (chips.length > 1) chips.push('<button type="button" class="dt-filter-chip dt-filter-chip--clear" data-clear-filter="all">Clear all</button>');
      const af = $('#dt-active-filters');
      af.innerHTML = chips.join('');
      af.hidden = chips.length === 0;
    },

    tasks(now) {
      const err = $('#dt-error');
      const empty = $('#dt-empty');
      if (root.dataset.dtState === 'loading') { this.list.innerHTML = ''; empty.hidden = true; err.hidden = true; return; }
      if (root.dataset.dtState === 'error') { this.list.innerHTML = ''; empty.hidden = true; err.hidden = false; return; }
      err.hidden = true;

      const items = Tasks.visible(now);
      $('#dt-view-count').textContent = items.length ? String(items.length) : '';
      if (Drag.active) return; // never re-render under the user's finger

      if (!items.length) {
        this.list.innerHTML = '';
        this.empty();
        empty.hidden = false;
        return;
      }
      empty.hidden = true;
      const manual = state.sort === 'manual' && state.view !== 'completed';
      const cats = catMap();
      let lastGroup = null;
      const html = [];
      items.forEach((t) => {
        const g = Tasks.groupOf(t, now);
        if (g && g !== lastGroup) {
          const n = items.filter((x) => Tasks.groupOf(x, now) === g).length;
          html.push(`<li class="dt-list__group${g === 'Overdue' ? ' dt-list__group--overdue' : ''}" role="presentation">${esc(g)} <span>${n}</span></li>`);
          lastGroup = g;
        }
        html.push(this.taskHTML(t, now, manual, cats));
      });
      this.list.innerHTML = html.join('');
    },

    taskHTML(t, now, manual, cats) {
      const overdue = Tasks.isOverdue(t, now);
      const soon = Tasks.isSoon(t, now);
      const cat = cats.get(t.category);
      const cls = ['dt-task', `dt-task--prio-${t.priority}`];
      if (t.is_completed) cls.push('is-done');
      if (overdue) cls.push('dt-task--overdue');
      if (soon) cls.push('dt-task--soon');
      if (typeof t.id === 'string') cls.push('dt-task--temp');

      const meta = [];
      if (t.is_completed && t.completed_at) {
        meta.push(`<span class="dt-meta dt-meta--done">${I.check} Done ${esc(Fmt.dateTime(t.completed_at, now))}</span>`);
      }
      if (t.due_date) {
        let mod = 'upcoming';
        if (t.is_completed) mod = '';
        else if (overdue) mod = 'overdue';
        else if (soon) mod = 'soon';
        else if (t.due_date === now.date) mod = 'today';
        let label = Fmt.due(t.due_date, t.due_time, now);
        let title = label;
        if (t.due_time && !t.is_completed) {
          const rel = Fmt.relative(Clock.wall(t.due_date, t.due_time), now);
          title += ` (${rel})`;
          if (soon) label += ` · ${rel}`;
        }
        if (overdue && !t.due_time) title += ' (overdue)';
        meta.push(`<span class="dt-meta dt-meta--date${mod ? ' dt-meta--' + mod : ''}" title="${esc(title)}">${t.due_time ? I.clock : I.cal}${esc(label)}</span>`);
      }
      if (!t.is_completed) {
        const at = Reminders.at(t);
        const snoozed = t.snoozed_until && Clock.parse(t.snoozed_until) > now.ms;
        if (snoozed) {
          meta.push(`<span class="dt-meta dt-meta--snooze" title="Reminder snoozed">${I.snooze}Snoozed · ${esc(Fmt.dateTime(t.snoozed_until, now))}</span>`);
        } else if (at !== null && Reminders.enabled()) {
          const sent = !!t.notification_sent_at && Clock.parse(t.notification_sent_at) >= at;
          const label = sent ? 'Reminder sent' : (at > now.ms ? `Reminder ${Fmt.relative(at, now)}` : 'Reminder due');
          meta.push(`<span class="dt-meta dt-meta--bell${sent ? ' is-sent' : ''}" title="${esc(label)}" aria-label="${esc(label)}">${I.bell}</span>`);
        }
      }
      if (t.recurrence) meta.push(`<span class="dt-meta dt-meta--repeat" title="Repeats ${esc(t.recurrence)}">${I.repeat}${esc(REC_LABEL[t.recurrence] || t.recurrence)}</span>`);
      if (cat) meta.push(`<span class="dt-meta dt-meta--cat" style="--dt-cat:${esc(cat.color)}"><i></i>${esc(cat.name)}</span>`);
      if (t.priority === 'high') meta.push(`<span class="dt-meta dt-meta--prio-high" title="High priority">${I.flag}High</span>`);
      if (t.priority === 'low') meta.push('<span class="dt-meta dt-meta--prio-low" title="Low priority">Low</span>');

      const firstNote = String(t.notes || '').split('\n').map((s) => s.trim()).filter(Boolean)[0] || '';
      const notes = firstNote ? `<div class="dt-task__notes">${esc(firstNote.slice(0, 200))}</div>` : '';
      const grip = manual && !t.is_completed ? `<button type="button" class="dt-task__grip" data-drag-handle aria-label="Drag to reorder" title="Drag to reorder">${I.grip}</button>` : '';
      const doneLabel = t.is_completed ? 'Mark as not completed' : 'Mark as completed';

      return `<li class="${cls.join(' ')}" data-id="${esc(t.id)}">${grip}`
        + `<button type="button" class="dt-check" data-action="toggle-complete" role="checkbox" aria-checked="${t.is_completed}" aria-label="${esc(doneLabel + ': ' + t.title)}">${I.check}</button>`
        + `<div class="dt-task__main" data-action="edit" tabindex="0" role="button" aria-label="${esc('Edit: ' + t.title)}">`
        + `<div class="dt-task__title">${esc(t.title)}</div><div class="dt-task__meta">${meta.join('')}</div>${notes}</div>`
        + '<div class="dt-task__actions">'
        + (t.is_completed ? '' : `<button type="button" class="dt-icon-btn dt-fav${t.is_favorite ? ' is-on' : ''}" data-action="toggle-favorite" aria-pressed="${!!t.is_favorite}" aria-label="${t.is_favorite ? 'Remove from favorites' : 'Add to favorites'}" title="${t.is_favorite ? 'Unfavorite' : 'Favorite'}">${I.star}</button>`)
        + `<button type="button" class="dt-icon-btn" data-action="open-menu" aria-haspopup="menu" aria-expanded="false" aria-label="More actions">${I.more}</button>`
        + '</div></li>';
    },

    empty() {
      const filtered = state.search || state.category || state.priority;
      const copy = {
        all: ['Nothing on your plate.', 'Capture something before you forget it.'],
        inbox: ['Your inbox is empty.', 'Add something before you forget.'],
        today: ['Nothing due today.', "Nothing urgent. You're all caught up."],
        upcoming: ['Nothing scheduled.', 'Tasks with a future date show up here.'],
        overdue: ['No overdue tasks.', 'Everything is on track.'],
        nodate: ['No undated tasks.', 'Every task has a date.'],
        favorites: ['No favorites yet.', 'Star important tasks to find them quickly.'],
        completed: ['No completed tasks yet.', 'Finished tasks will collect here.'],
      };
      const [title, text] = filtered ? ['No matching tasks.', 'Try a different search or clear the filters.'] : copy[state.view];
      $('#dt-empty-title').textContent = title;
      $('#dt-empty-text').textContent = text;
      const btn = $('#dt-empty-action');
      if (filtered) { btn.hidden = false; btn.textContent = 'Clear filters'; btn.dataset.clearFilter = 'all'; delete btn.dataset.action; }
      else if (state.view !== 'completed' && state.view !== 'overdue') { btn.hidden = false; btn.textContent = 'Add a task'; btn.dataset.action = 'focus-quickadd'; delete btn.dataset.clearFilter; }
      else btn.hidden = true;
    },

    flash(id) {
      const li = this.list.querySelector(`.dt-task[data-id="${CSS.escape(String(id))}"]`);
      if (!li) return;
      li.classList.add('dt-task--flash');
      setTimeout(() => li.classList.remove('dt-task--flash'), 1300);
    },
  };

  /* ======================================================================
   * Task form (create / edit modal)
   * ==================================================================== */
  const TaskForm = {
    modal: $('#dt-task-modal'),
    form: $('#dt-task-form'),
    editingId: null,

    open(opts) {
      const { task = null, preset = {}, focus = 'title' } = opts || {};
      const f = this.form;
      const src = task || Object.assign({ title: '', notes: '', due_date: null, due_time: null, category: '', priority: 'medium', recurrence: '', is_favorite: false }, preset);
      this.editingId = task ? task.id : null;
      f.reset();
      fillCategorySelects();
      f.elements.title.value = src.title || '';
      f.elements.notes.value = src.notes || '';
      f.elements.due_date.value = src.due_date || '';
      f.elements.due_time.value = src.due_time || '';
      f.elements.category.value = src.category || '';
      f.elements.recurrence.value = src.recurrence || '';
      f.elements.is_favorite.checked = !!src.is_favorite;
      $$('input[name="priority"]', f).forEach((r) => { r.checked = r.value === (src.priority || 'medium'); });
      syncDateDependents(f);
      f.elements.due_time.value = src.due_date ? (src.due_time || '') : '';
      f.elements.recurrence.value = src.due_date ? (src.recurrence || '') : '';

      $('#dt-task-modal-title').textContent = task ? 'Edit task' : 'New task';
      $('#dt-task-save').textContent = task ? 'Save changes' : 'Add task';
      $('[data-action="delete-from-modal"]', f).hidden = !task;
      $('[data-action="restore-from-modal"]', f).hidden = !(task && task.is_completed);
      this.error('');
      const now = Clock.now();
      const meta = [];
      if (task) {
        meta.push(`Created ${Fmt.dateTime(task.created_at, now)}`);
        if (task.is_completed && task.completed_at) meta.push(`Completed ${Fmt.dateTime(task.completed_at, now)}`);
        else if (task.updated_at && task.updated_at !== task.created_at) meta.push(`Updated ${Fmt.dateTime(task.updated_at, now)}`);
      }
      $('#dt-task-meta').textContent = meta.join(' · ');
      Modal.open(this.modal, `[name="${focus}"]`);
    },

    error(msg) {
      const el = $('#dt-task-form-error');
      el.textContent = msg;
      el.hidden = !msg;
    },

    read() {
      const f = this.form.elements;
      const pr = $('input[name="priority"]:checked', this.form);
      return {
        title: f.title.value.trim(),
        notes: f.notes.value,
        due_date: f.due_date.value || null,
        due_time: f.due_date.value && f.due_time.value ? f.due_time.value : null,
        category: f.category.value,
        priority: pr ? pr.value : 'medium',
        recurrence: f.due_date.value ? f.recurrence.value : '',
        is_favorite: f.is_favorite.checked,
      };
    },

    async submit(e) {
      e.preventDefault();
      const data = this.read();
      if (!data.title) { this.error('Give the task a title.'); this.form.elements.title.focus(); return; }
      const btn = $('#dt-task-save');
      btn.classList.add('is-loading');
      btn.disabled = true;
      this.error('');
      try {
        if (this.editingId !== null) {
          const res = await Api.update(this.editingId, data);
          upsert(res.task);
          Modal.close(this.modal);
          View.render();
          View.flash(res.task.id);
          Toast.success('Task updated');
        } else {
          const res = await Api.create(data);
          upsert(res.task);
          Modal.close(this.modal);
          View.render();
          View.flash(res.task.id);
          App.announceCreated(res.task);
        }
      } catch (err) {
        this.error(err.message);
      } finally {
        btn.classList.remove('is-loading');
        btn.disabled = false;
      }
    },

    quickDate(which) {
      const f = this.form.elements;
      const now = Clock.now();
      if (which === 'today') f.due_date.value = now.date;
      else if (which === 'tomorrow') f.due_date.value = Clock.addDays(now.date, 1);
      else if (which === 'next_week') f.due_date.value = Clock.nextWeekStart(now);
      else f.due_date.value = '';
      syncDateDependents(this.form);
    },
  };

  /* ======================================================================
   * Context menu
   * ==================================================================== */
  const Menu = {
    el: $('#dt-menu'),
    anchor: null,
    taskId: null,

    open(task, anchor) {
      this.close();
      this.taskId = task.id;
      this.anchor = anchor;
      const item = (action, icon, label, extra) => `<button type="button" class="dt-menu__item${extra || ''}" role="menuitem" data-menu="${action}">${icon}<span>${esc(label)}</span></button>`;
      let html = '';
      if (task.is_completed) {
        html = item('restore', I.undo, 'Restore task') + item('edit', I.edit, 'Edit') + '<div class="dt-menu__sep"></div>' + item('delete', I.trash, 'Delete', ' dt-menu__item--danger');
      } else {
        const pill = (attr, val, label, on) => `<button type="button" class="dt-menu__pill${on ? ' is-active' : ''}" role="menuitem" ${attr}="${val}">${esc(label)}</button>`;
        html = item('edit', I.edit, 'Edit')
          + item('notes', I.note, task.notes ? 'Edit notes' : 'Add notes')
          + item('favorite', I.star, task.is_favorite ? 'Remove from favorites' : 'Add to favorites')
          + '<div class="dt-menu__sep"></div><div class="dt-menu__label">Snooze / reschedule</div><div class="dt-menu__row">'
          + pill('data-snooze', 'later_today', 'Later today') + pill('data-snooze', 'tomorrow', 'Tomorrow') + pill('data-snooze', 'next_week', 'Next week')
          + '</div>'
          + (task.due_date ? item('remind10', I.bell, 'Remind me in 10 minutes') : '')
          + item('reschedule', I.cal, task.due_date ? 'Change date / time…' : 'Set a date…')
          + '<div class="dt-menu__sep"></div><div class="dt-menu__label">Priority</div><div class="dt-menu__row">'
          + pill('data-set-priority', 'low', 'Low', task.priority === 'low') + pill('data-set-priority', 'medium', 'Medium', task.priority === 'medium') + pill('data-set-priority', 'high', 'High', task.priority === 'high')
          + '</div><div class="dt-menu__sep"></div>'
          + item('complete', I.done, 'Mark complete')
          + item('delete', I.trash, 'Delete', ' dt-menu__item--danger');
      }
      this.el.innerHTML = html;
      this.el.hidden = false;
      anchor.setAttribute('aria-expanded', 'true');
      const r = anchor.getBoundingClientRect();
      const mw = this.el.offsetWidth;
      const mh = this.el.offsetHeight;
      let top = r.bottom + 6;
      if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
      const left = Math.min(Math.max(8, r.right - mw), window.innerWidth - mw - 8);
      this.el.style.top = `${top}px`;
      this.el.style.left = `${left}px`;
      const first = this.el.querySelector('button');
      if (first) first.focus({ preventScroll: true });
    },

    close() {
      if (this.el.hidden) return;
      this.el.hidden = true;
      this.el.innerHTML = '';
      if (this.anchor) this.anchor.setAttribute('aria-expanded', 'false');
      this.anchor = null;
      this.taskId = null;
    },

    isOpen() { return !this.el.hidden; },

    handle(btn) {
      const task = getTask(this.taskId);
      const anchor = this.anchor;
      this.close();
      if (!task) return;
      if (btn.dataset.snooze) return Actions.snooze(task, btn.dataset.snooze);
      if (btn.dataset.setPriority) return Actions.update(task, { priority: btn.dataset.setPriority }, `Priority set to ${btn.dataset.setPriority}`);
      switch (btn.dataset.menu) {
        case 'edit': return TaskForm.open({ task });
        case 'notes': return TaskForm.open({ task, focus: 'notes' });
        case 'reschedule': return TaskForm.open({ task, focus: 'due_date' });
        case 'favorite': return Actions.toggleFavorite(task);
        case 'remind10': return Actions.snooze(task, 'minutes', 10);
        case 'complete': return Actions.complete(task, anchor && anchor.closest('.dt-task'));
        case 'restore': return Actions.restore(task);
        case 'delete': return Actions.remove(task);
        default: return undefined;
      }
    },
  };

  /* ======================================================================
   * Actions — optimistic updates with rollback
   * ==================================================================== */
  const Actions = {
    async quickAdd(e) {
      e.preventDefault();
      const form = $('#dt-quickadd');
      const input = $('#dt-quickadd-input');
      const title = input.value.trim();
      if (!title) { input.focus(); return; }
      if (!state.loaded) { Toast.error('Still loading your tasks. Try again in a moment.'); return; }

      const data = { title };
      const extrasOpen = !$('#dt-quickadd-extras').hidden;
      if (extrasOpen) {
        const f = form.elements;
        if (f.due_date.value) data.due_date = f.due_date.value;
        if (f.due_date.value && f.due_time.value) data.due_time = f.due_time.value;
        if (f.category.value) data.category = f.category.value;
        data.priority = f.priority.value;
        if (f.is_favorite.checked) data.is_favorite = true;
      }
      // Keep the new task visible in the current filtered context. Never a date.
      if (!data.category && state.category) data.category = state.category;
      if (state.view === 'favorites') data.is_favorite = true;

      // Optimistic temporary task.
      const tempId = `tmp-${++state.tempSeq}`;
      let minSort = 0;
      state.tasks.forEach((t) => { if (t.sort_order < minSort) minSort = t.sort_order; });
      const stamp = Clock.mysqlNow();
      state.tasks.set(tempId, {
        id: tempId, title, notes: '', due_date: data.due_date || null, due_time: data.due_time || null, timezone: '',
        category: data.category || '', priority: data.priority || 'medium', is_completed: false, completed_at: null,
        is_favorite: !!data.is_favorite, recurrence: '', snoozed_until: null, notification_sent_at: null,
        sort_order: minSort - 1, created_at: stamp, updated_at: stamp,
      });
      input.value = '';
      if (extrasOpen) {
        ['due_date', 'due_time', 'category'].forEach((n) => { form.elements[n].value = ''; });
        form.elements.priority.value = 'medium';
        form.elements.is_favorite.checked = false;
        syncDateDependents(form);
      }
      View.render();
      input.focus();

      try {
        const res = await Api.create(data);
        state.tasks.delete(tempId);
        upsert(res.task);
        View.render();
        View.flash(res.task.id);
        App.announceCreated(res.task);
      } catch (err) {
        state.tasks.delete(tempId);
        View.render();
        if (!input.value) input.value = title;
        Toast.error(`Couldn't save the task. ${err.message}`);
      }
    },

    async complete(task, li) {
      if (!task || typeof task.id !== 'number') return;
      const prev = Object.assign({}, task);
      const leaving = state.view !== 'completed';
      if (li) li.classList.add('is-completing', 'is-done');
      task.is_completed = true;
      task.completed_at = Clock.mysqlNow();
      state.completedTotal++;
      View.stats(Tasks.counts(Clock.now()));

      const anim = (async () => {
        await wait(420);
        if (li && leaving) li.classList.add('is-leaving');
        await wait(200);
      })();
      try {
        const [res] = await Promise.all([Api.complete(task.id), anim]);
        upsert(res.task);
        if (res.next) upsert(res.next);
        View.render();
        const now = Clock.now();
        const msg = res.next ? `Completed. Next one: ${Fmt.due(res.next.due_date, res.next.due_time, now)}` : 'Task completed';
        Toast.success(msg, { action: { label: 'Undo', fn: () => Actions.restore(getTask(task.id)) } });
      } catch (err) {
        await anim;
        Object.assign(task, prev);
        state.completedTotal = Math.max(0, state.completedTotal - 1);
        View.render();
        Toast.error(`Couldn't complete the task. ${err.message}`);
      }
    },

    async restore(task) {
      if (!task || !task.is_completed) return;
      const prev = Object.assign({}, task);
      task.is_completed = false;
      task.completed_at = null;
      state.completedTotal = Math.max(0, state.completedTotal - 1);
      View.render();
      try {
        const res = await Api.undo(task.id);
        upsert(res.task);
        if (res.removed_id) state.tasks.delete(res.removed_id);
        View.render();
        View.flash(task.id);
        Toast.show('Task restored');
      } catch (err) {
        Object.assign(task, prev);
        state.completedTotal++;
        View.render();
        Toast.error(`Couldn't restore the task. ${err.message}`);
      }
    },

    async toggleFavorite(task) {
      if (!task || typeof task.id !== 'number') return;
      const value = !task.is_favorite;
      task.is_favorite = value;
      View.render();
      try {
        const res = await Api.update(task.id, { is_favorite: value });
        upsert(res.task);
        View.render();
      } catch (err) {
        task.is_favorite = !value;
        View.render();
        Toast.error(`Couldn't update favorite. ${err.message}`);
      }
    },

    async update(task, data, message) {
      if (!task || typeof task.id !== 'number') return;
      try {
        const res = await Api.update(task.id, data);
        upsert(res.task);
        View.render();
        if (message) Toast.show(message);
      } catch (err) {
        Toast.error(err.message);
      }
    },

    async snooze(task, preset, minutes) {
      if (!task || typeof task.id !== 'number') return;
      try {
        const res = await Api.snooze(task.id, preset, minutes);
        upsert(res.task);
        View.render();
        const now = Clock.now();
        const t = res.task;
        const msg = preset === 'minutes'
          ? `Reminder snoozed until ${Fmt.dateTime(t.snoozed_until, now)}`
          : `Rescheduled to ${Fmt.due(t.due_date, t.due_time, now)}`;
        Toast.show(msg);
      } catch (err) {
        Toast.error(`Couldn't snooze. ${err.message}`);
      }
    },

    async remove(task) {
      if (!task || typeof task.id !== 'number') return;
      const ok = await Confirm.ask({ title: 'Delete this task?', text: `“${task.title}” will be permanently deleted.`, ok: 'Delete' });
      if (!ok) return;
      const li = View.list.querySelector(`.dt-task[data-id="${task.id}"]`);
      if (li) li.classList.add('is-leaving');
      try {
        await Api.remove(task.id);
        state.tasks.delete(task.id);
        if (task.is_completed) state.completedTotal = Math.max(0, state.completedTotal - 1);
        if (Modal.top() === TaskForm.modal && TaskForm.editingId === task.id) Modal.close(TaskForm.modal);
        await wait(160);
        View.render();
        Toast.show('Task deleted');
      } catch (err) {
        if (li) li.classList.remove('is-leaving');
        Toast.error(`Couldn't delete the task. ${err.message}`);
      }
    },
  };

  /* ======================================================================
   * Reminders — in-app cards + Notifications API.
   *
   * Browser JavaScript cannot run when the tab/browser is closed, so these
   * only fire while the dashboard is open (a background tab is fine). For
   * reminders with the browser closed, enable e-mail reminders (WP-Cron).
   *
   * De-duplication: each reminder has a key "<taskId>@<reminderTime>".
   * Fired keys are stored in localStorage (shared by all tabs) and the
   * server records notification_sent_at, so other devices skip it too.
   * ==================================================================== */
  const Reminders = {
    cfg: Object.assign({ inApp: true, browser: false, lead: 0, dateOnly: '' }, Store.get('reminders', {})),
    fired: Store.get('fired', {}),
    timer: null,
    STALE_MS: 6 * 3600000,

    save() { Store.set('reminders', this.cfg); },
    supported() { return 'Notification' in window; },
    permission() {
      if (!this.supported()) return 'unsupported';
      if (window.isSecureContext === false) return 'insecure';
      return Notification.permission;
    },
    enabled() { return !!(this.cfg.inApp || (this.cfg.browser && this.permission() === 'granted')); },

    /** Reminder time (wall ms) for a task, or null if it has none. */
    at(t) {
      if (!t || t.is_completed || !t.due_date) return null;
      if (t.snoozed_until) return Clock.parse(t.snoozed_until);
      if (t.due_time) return Clock.wall(t.due_date, t.due_time) - (Number(this.cfg.lead) || 0) * 60000;
      if (this.cfg.dateOnly) return Clock.wall(t.due_date, this.cfg.dateOnly);
      return null;
    },

    start() {
      this.prune();
      clearInterval(this.timer);
      this.tick();
      this.timer = setInterval(() => this.tick(), 20000);
    },

    prune() {
      const cutoff = Date.now() - 3 * 86400000;
      const f = Store.get('fired', {});
      Object.keys(f).forEach((k) => { if (f[k] < cutoff) delete f[k]; });
      this.fired = f;
      Store.set('fired', f);
    },

    tick() {
      if (!state.loaded || !this.enabled()) return;
      const now = Clock.now();
      this.fired = Store.get('fired', {}); // pick up keys fired by other tabs
      const due = [];
      state.tasks.forEach((t) => {
        if (typeof t.id !== 'number') return;
        const at = this.at(t);
        if (at === null || now.ms < at || now.ms - at > this.STALE_MS) return;
        // Skip tasks that were already past due when created (timed tasks), or
        // created after their date-only reminder time — that would just echo
        // back what the user typed. A task created inside its lead window
        // (due in 3 min, 5 min lead) still reminds right away.
        const created = Clock.parse(t.created_at);
        const ref = t.due_time ? Clock.wall(t.due_date, t.due_time) : at;
        if (created !== null && created > ref && !t.snoozed_until) return;
        const key = `${t.id}@${at}`;
        if (this.fired[key]) return;
        const sent = Clock.parse(t.notification_sent_at);
        if (sent !== null && sent >= at) return;
        due.push({ t, key });
      });
      if (!due.length) return;
      due.forEach((d) => { this.fired[d.key] = Date.now(); });
      Store.set('fired', this.fired);
      this.deliver(due.map((d) => d.t), now);
      due.forEach((d) => {
        Api.notified(d.t.id).then((r) => { if (r && r.task) { upsert(r.task); View.render(); } }).catch(() => {});
      });
    },

    whenText(t, now) {
      if (!t.due_date) return '';
      const due = Fmt.due(t.due_date, t.due_time, now);
      if (t.due_time) {
        const ms = Clock.wall(t.due_date, t.due_time);
        return `Due ${due} · ${ms < now.ms ? 'overdue' : Fmt.relative(ms, now)}`;
      }
      return `Due ${due}`;
    },

    deliver(tasks, now) {
      let systemShown = false;
      const background = document.hidden || !document.hasFocus();
      if (this.cfg.browser && this.permission() === 'granted' && (background || !this.cfg.inApp)) {
        systemShown = this.system(tasks, now);
      }
      if (this.cfg.inApp || !systemShown) this.card(tasks, now);
    },

    system(tasks, now) {
      try {
        const single = tasks.length === 1;
        const n = new Notification(single ? tasks[0].title : `${tasks.length} DevTasks reminders`, {
          body: single ? this.whenText(tasks[0], now) : tasks.slice(0, 5).map((t) => `• ${t.title}`).join('\n'),
          tag: `devtasks-${tasks.map((t) => t.id).join('-')}`,
        });
        n.onclick = () => {
          window.focus();
          if (single && getTask(tasks[0].id)) TaskForm.open({ task: getTask(tasks[0].id) });
          n.close();
        };
        return true;
      } catch (e) {
        return false; // e.g. Android Chrome requires a service worker for notifications
      }
    },

    card(tasks, now) {
      const wrap = $('#dt-reminders');
      const el = document.createElement('div');
      el.className = 'dt-reminder';
      el.setAttribute('role', 'alert');
      const single = tasks.length === 1;
      const t = tasks[0];
      const real = single && typeof t.id === 'number' && t.id > 0;
      el.innerHTML = `<button type="button" class="dt-icon-btn dt-icon-btn--sm dt-reminder__close" data-reminder="dismiss" aria-label="Dismiss reminder">${I.x}</button>`
        + `<div class="dt-reminder__kicker">${I.bell} Reminder</div>`
        + (single
          ? `<p class="dt-reminder__title">${esc(t.title)}</p><p class="dt-reminder__when">${esc(this.whenText(t, now))}</p>`
          : `<p class="dt-reminder__title">${tasks.length} tasks need your attention</p><ul class="dt-reminder__list">${tasks.slice(0, 5).map((x) => `<li>• ${esc(x.title)}${x.due_time ? ' · ' + esc(Fmt.time(x.due_time)) : ''}</li>`).join('')}</ul>`)
        + '<div class="dt-reminder__actions">'
        + (real
          ? `<button type="button" class="dt-btn dt-btn--primary dt-btn--sm" data-reminder="done" data-id="${t.id}">Mark done</button><button type="button" class="dt-btn dt-btn--ghost dt-btn--sm" data-reminder="snooze" data-id="${t.id}">Snooze 10 min</button><button type="button" class="dt-btn dt-btn--ghost dt-btn--sm" data-reminder="open" data-id="${t.id}">Open</button>`
          : (single ? '' : '<button type="button" class="dt-btn dt-btn--primary dt-btn--sm" data-reminder="today">Show today</button>'))
        + '</div>';
      wrap.appendChild(el);
      while (wrap.children.length > 3) wrap.firstElementChild.remove();
    },

    handle(btn) {
      const card = btn.closest('.dt-reminder');
      const action = btn.dataset.reminder;
      const task = btn.dataset.id ? getTask(btn.dataset.id) : null;
      if (card) card.remove();
      if (action === 'done' && task) Actions.complete(task, View.list.querySelector(`.dt-task[data-id="${task.id}"]`));
      else if (action === 'snooze' && task) Actions.snooze(task, 'minutes', 10);
      else if (action === 'open' && task) TaskForm.open({ task });
      else if (action === 'today') App.setView('today');
    },

    /** Header pill: the next upcoming reminder within 24h. */
    renderPill(now) {
      const pill = $('#dt-next-reminder');
      let next = null;
      if (this.enabled()) {
        state.tasks.forEach((t) => {
          if (typeof t.id !== 'number') return;
          const at = this.at(t);
          if (at === null || at <= now.ms || at - now.ms > 86400000) return;
          if (!next || at < next.at) next = { t, at };
        });
      }
      if (!next) { pill.hidden = true; return; }
      pill.hidden = false;
      pill.dataset.id = String(next.t.id);
      pill.classList.toggle('is-soon', next.at - now.ms <= 15 * 60000);
      pill.title = `Next reminder: ${next.t.title}`;
      pill.innerHTML = `${I.bell}<span>${esc(next.t.title)}</span><span>· ${esc(Fmt.relative(next.at, now))}</span>`;
    },

    async enableBrowser(on) {
      if (!on) { this.cfg.browser = false; this.save(); return true; }
      const p = this.permission();
      if (p === 'unsupported' || p === 'insecure') return false;
      let result = p;
      if (p === 'default') {
        try { result = await Notification.requestPermission(); } catch (e) { result = 'denied'; }
      }
      this.cfg.browser = result === 'granted';
      this.save();
      return this.cfg.browser;
    },

    test() {
      const now = Clock.now();
      const fake = { id: 0, title: 'Test reminder — reminders are working', due_date: now.date, due_time: now.time, is_completed: false };
      let shown = false;
      if (this.cfg.browser && this.permission() === 'granted') shown = this.system([fake], now);
      if (this.cfg.inApp || !shown) this.card([fake], now);
    },

    statusText() {
      switch (this.permission()) {
        case 'unsupported': return ['This browser does not support notifications.', true];
        case 'insecure': return ['Notifications need HTTPS. Your site is loaded over HTTP.', true];
        case 'denied': return ['Blocked in your browser settings. Allow notifications for this site to use them.', true];
        case 'granted': return [this.cfg.browser ? 'On. You will get system notifications when this tab is not focused.' : 'Permission granted. Turn on to receive them.', false];
        default: return ['Your browser will ask for permission when you turn this on.', false];
      }
    },
  };

  /* ======================================================================
   * Settings modal
   * ==================================================================== */
  const Settings = {
    modal: $('#dt-settings-modal'),
    server: null,

    async open(section) {
      const r = Reminders.cfg;
      $('#dt-set-inapp').checked = !!r.inApp;
      $('#dt-set-browser').checked = !!r.browser && Reminders.permission() === 'granted';
      $('#dt-set-lead').value = String(r.lead || 0);
      $('#dt-set-dateonly').value = r.dateOnly || '';
      this.renderStatus();
      Theme.apply();
      this.renderCategories(state.categories);
      $('#dt-about').textContent = `DevTasks app v${CFG.version} · API v${CFG.serverVersion || '?'} · Site timezone: ${CFG.site.timezone || 'UTC'}`;
      $('#dt-account-name').textContent = `Signed in as ${(CFG.user && (CFG.user.display_name || CFG.user.login)) || Auth.user()}`;
      $('#dt-account-site').textContent = CFG.wordpressUrl;
      Modal.open(this.modal, section === 'categories' ? '#dt-cat-editor input[type="text"]' : '.dt-segment__btn.is-active');
      if (section === 'categories') {
        const sec = $('#dt-cat-editor');
        if (sec) sec.scrollIntoView({ block: 'center' });
      }

      const emailToggle = $('#dt-set-email');
      emailToggle.disabled = true;
      try {
        const res = await Api.settings();
        this.server = res.settings;
        emailToggle.checked = !!this.server.email_reminders;
        $('#dt-set-email-lead').value = String(this.server.email_lead_minutes);
        $('#dt-email-address').textContent = this.server.email ? `Sent to ${this.server.email}` : 'Uses your WordPress account e-mail.';
        const note = $('#dt-email-note');
        if (this.server.wp_cron_disabled) {
          note.textContent = 'WP-Cron is disabled on this site (DISABLE_WP_CRON). E-mails are only sent if a server cron job calls wp-cron.php regularly.';
          note.classList.add('is-warning');
        }
        emailToggle.disabled = false;
      } catch (err) {
        $('#dt-email-address').textContent = `Couldn't load e-mail settings: ${err.message}`;
      }
    },

    renderStatus() {
      const [text, warn] = Reminders.statusText();
      const el = $('#dt-notif-status');
      el.textContent = text;
      el.classList.toggle('is-warning', warn);
      const p = Reminders.permission();
      $('#dt-set-browser').disabled = p === 'unsupported' || p === 'insecure' || p === 'denied';
    },

    renderCategories(cats) {
      $('#dt-cat-editor').innerHTML = cats.map((c) => this.catRow(c)).join('');
    },

    catRow(c) {
      return `<li data-slug="${esc(c.slug || '')}"><input type="color" value="${esc(c.color || '#8b95a7')}" aria-label="Category color">`
        + `<input type="text" class="dt-input dt-input--sm" maxlength="40" value="${esc(c.name || '')}" placeholder="Category name" aria-label="Category name">`
        + `<button type="button" class="dt-icon-btn dt-icon-btn--sm" data-action="remove-category" aria-label="Delete category">${I.trash}</button></li>`;
    },

    addCategory() {
      const colors = ['#7c8cff', '#f2777a', '#5ccfa0', '#e6b450', '#4fb3d9', '#c594c5', '#f99157', '#8b95a7'];
      const ul = $('#dt-cat-editor');
      ul.insertAdjacentHTML('beforeend', this.catRow({ slug: '', name: '', color: colors[ul.children.length % colors.length] }));
      ul.lastElementChild.querySelector('input[type="text"]').focus();
    },

    async saveCategories(btn) {
      const cats = $$('#dt-cat-editor li').map((li) => ({
        slug: li.dataset.slug || '',
        name: li.querySelector('input[type="text"]').value.trim(),
        color: li.querySelector('input[type="color"]').value,
      })).filter((c) => c.name);
      btn.classList.add('is-loading');
      try {
        const res = await Api.saveCategories(cats);
        const removed = new Set(res.removed || []);
        state.categories = res.categories;
        if (removed.has(state.category)) state.category = '';
        state.tasks.forEach((t) => { if (removed.has(t.category)) t.category = ''; });
        this.renderCategories(state.categories);
        fillCategorySelects();
        View.render();
        Toast.success('Categories saved');
      } catch (err) {
        Toast.error(`Couldn't save categories. ${err.message}`);
      } finally {
        btn.classList.remove('is-loading');
      }
    },

    async saveEmail(patch) {
      try {
        const res = await Api.saveSettings(patch);
        this.server = res.settings;
        $('#dt-set-email').checked = !!this.server.email_reminders;
        Toast.show(this.server.email_reminders ? 'E-mail reminders on' : 'E-mail reminders updated');
      } catch (err) {
        if (this.server) $('#dt-set-email').checked = !!this.server.email_reminders;
        Toast.error(`Couldn't save. ${err.message}`);
      }
    },

    bind() {
      $('#dt-set-inapp').addEventListener('change', (e) => { Reminders.cfg.inApp = e.target.checked; Reminders.save(); View.render(); });
      $('#dt-set-lead').addEventListener('change', (e) => { Reminders.cfg.lead = Number(e.target.value) || 0; Reminders.save(); View.render(); });
      $('#dt-set-dateonly').addEventListener('change', (e) => { Reminders.cfg.dateOnly = e.target.value || ''; Reminders.save(); View.render(); });
      $('#dt-set-browser').addEventListener('change', async (e) => {
        const ok = await Reminders.enableBrowser(e.target.checked);
        e.target.checked = e.target.checked && ok;
        if (!ok && e.target.checked === false && Reminders.permission() === 'denied') Toast.error('Notifications are blocked for this site in your browser settings.');
        this.renderStatus();
        View.render();
      });
      $('#dt-set-email').addEventListener('change', (e) => this.saveEmail({ email_reminders: e.target.checked }));
      $('#dt-set-email-lead').addEventListener('change', (e) => this.saveEmail({ email_lead_minutes: Number(e.target.value) }));
    },
  };

  /* ======================================================================
   * Theme
   * ==================================================================== */
  const Theme = {
    choice: Store.get('theme', null),
    mq: window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null,
    init() {
      if (!this.choice) this.choice = CFG.theme || 'dark';
      if (this.mq && this.mq.addEventListener) this.mq.addEventListener('change', () => { if (this.choice === 'system') this.apply(); });
      this.apply();
    },
    resolved() {
      if (this.choice === 'system') return this.mq && this.mq.matches ? 'light' : 'dark';
      return this.choice === 'light' ? 'light' : 'dark';
    },
    apply() {
      root.dataset.dtTheme = this.resolved();
      $$('[data-theme-choice]').forEach((b) => b.classList.toggle('is-active', b.dataset.themeChoice === this.choice));
    },
    set(choice) { this.choice = choice; Store.set('theme', choice); this.apply(); },
    toggle() { this.set(this.resolved() === 'dark' ? 'light' : 'dark'); },
  };

  /* ======================================================================
   * Drag & drop ordering (manual sort mode). Pointer events → mouse + touch.
   * ==================================================================== */
  const Drag = {
    active: null,
    start(e, handle) {
      if (state.sort !== 'manual' || state.view === 'completed' || e.button > 0) return;
      const li = handle.closest('.dt-task');
      if (!li || li.classList.contains('dt-task--temp')) return;
      e.preventDefault();
      this.active = { li, list: li.parentElement, before: this.order(li.parentElement) };
      li.classList.add('is-dragging');
      document.addEventListener('pointermove', this.move, { passive: false });
      document.addEventListener('pointerup', this.end);
      document.addEventListener('pointercancel', this.end);
    },
    order(list) { return $$('.dt-task', list).map((n) => n.dataset.id); },
    move: (e) => {
      const a = Drag.active;
      if (!a) return;
      e.preventDefault();
      const y = e.clientY;
      let target = null;
      const siblings = $$('.dt-task:not(.is-dragging)', a.list);
      for (let i = 0; i < siblings.length; i++) {
        const r = siblings[i].getBoundingClientRect();
        if (y < r.top + r.height / 2) { target = siblings[i]; break; }
      }
      if (target) { if (target !== a.li.nextElementSibling) a.list.insertBefore(a.li, target); }
      else if (a.list.lastElementChild !== a.li) a.list.appendChild(a.li);
      // Auto-scroll near the edges.
      const scroller = CFG.fullscreen ? $('#dt-main') : null;
      const edge = 70;
      const top = scroller ? scroller.getBoundingClientRect().top : 0;
      const bottom = scroller ? scroller.getBoundingClientRect().bottom : window.innerHeight;
      const delta = y < top + edge ? -12 : (y > bottom - edge ? 12 : 0);
      if (delta) (scroller || window).scrollBy(0, delta);
    },
    end: async () => {
      const a = Drag.active;
      if (!a) return;
      Drag.active = null;
      document.removeEventListener('pointermove', Drag.move);
      document.removeEventListener('pointerup', Drag.end);
      document.removeEventListener('pointercancel', Drag.end);
      a.li.classList.remove('is-dragging');
      const after = Drag.order(a.list);
      if (after.join() === a.before.join()) return;
      const ids = after.map(Number).filter((n) => n > 0);
      const slots = ids.map((id) => getTask(id).sort_order).sort((x, y) => x - y);
      ids.forEach((id, i) => { getTask(id).sort_order = slots[i]; });
      try {
        const res = await Api.reorder(ids);
        Object.keys(res.order || {}).forEach((id) => {
          const t = state.tasks.get(Number(id));
          if (t) t.sort_order = res.order[id];
        });
        View.render();
      } catch (err) {
        Toast.error(`Couldn't save the new order. ${err.message}`);
        App.loadTasks({ silent: true });
      }
    },
  };

  /* ======================================================================
   * App — events, shortcuts, boot
   * ==================================================================== */
  const App = {
    sessionShown: false,

    setView(view) {
      if (!VIEWS[view]) return;
      state.view = view;
      Store.set('view', view);
      this.closeSidebar();
      View.render();
      const main = $('#dt-main');
      if (CFG.fullscreen && main) main.scrollTo({ top: 0 });
    },

    presetFromView() {
      const p = {};
      if (state.category) p.category = state.category;
      if (state.view === 'favorites') p.is_favorite = true;
      return p;
    },

    announceCreated(task) {
      const now = Clock.now();
      if (Tasks.inView(task, state.view, now) && Tasks.matches(task)) {
        Toast.success('Task added');
        return;
      }
      const target = task.due_date ? (task.due_date === now.date ? 'today' : (task.due_date > now.date ? 'upcoming' : 'overdue')) : (task.category ? 'nodate' : 'inbox');
      Toast.success(`Added to ${VIEWS[target]}`, { action: { label: 'View', fn: () => { this.clearFilters(); this.setView(target); View.flash(task.id); } } });
    },

    clearFilters(which) {
      if (!which || which === 'all' || which === 'search') { state.search = ''; $('#dt-search').value = ''; }
      if (!which || which === 'all' || which === 'category') state.category = '';
      if (!which || which === 'all' || which === 'priority') state.priority = '';
      View.render();
    },

    openSidebar() { root.classList.add('is-sidebar-open'); $('.dt-scrim').hidden = root.dataset.dtSize !== 'sm'; },
    closeSidebar() { root.classList.remove('is-sidebar-open'); $('.dt-scrim').hidden = true; },

    openSearch() {
      $('#dt-search-wrap').classList.add('is-open');
      const s = $('#dt-search');
      s.focus();
      s.select();
    },

    async loadTasks(opts) {
      const silent = opts && opts.silent;
      if (!silent) { root.dataset.dtState = 'loading'; View.render(); }
      try {
        const res = await Api.list();
        const map = new Map();
        (res.tasks || []).forEach((t) => map.set(t.id, t));
        state.tasks.forEach((t, k) => { if (typeof k === 'string') map.set(k, t); }); // keep pending temps
        state.tasks = map;
        state.completedTotal = (res.meta && res.meta.completed_total) || 0;
        state.loaded = true;
        state.lastLoad = Date.now();
        root.dataset.dtState = 'ready';
      } catch (err) {
        if (!silent || !state.loaded) {
          $('#dt-error-text').textContent = err.message;
          root.dataset.dtState = 'error';
        }
      }
      View.render();
    },

    async loadCategories() {
      try {
        const res = await Api.categories();
        state.categories = res.categories || [];
      } catch (err) {
        state.categories = [];
      }
      fillCategorySelects();
    },

    /** Server-side search, used for completed tasks beyond the loaded window. */
    serverSearch: debounce(async () => {
      const q = state.search;
      if (state.view !== 'completed' || q.length < 2) return;
      try {
        const res = await Api.search(q);
        let added = false;
        (res.tasks || []).forEach((t) => { if (!state.tasks.has(t.id)) { state.tasks.set(t.id, t); added = true; } });
        if (added && q === state.search) View.render();
      } catch (e) { /* local results are still shown */ }
    }, 350),

    onClick(e) {
      const target = e.target;

      // Menu items
      const menuBtn = target.closest('#dt-menu [data-menu], #dt-menu [data-snooze], #dt-menu [data-set-priority]');
      if (menuBtn) { Menu.handle(menuBtn); return; }
      if (Menu.isOpen() && !target.closest('#dt-menu') && !target.closest('[data-action="open-menu"]')) Menu.close();

      // Reminder cards
      const remBtn = target.closest('[data-reminder]');
      if (remBtn) { Reminders.handle(remBtn); return; }

      const viewBtn = target.closest('[data-view]');
      if (viewBtn) { this.setView(viewBtn.dataset.view); return; }

      const catBtn = target.closest('[data-cat-filter]');
      if (catBtn) {
        state.category = state.category === catBtn.dataset.catFilter ? '' : catBtn.dataset.catFilter;
        this.closeSidebar();
        View.render();
        return;
      }

      const prioBtn = target.closest('.dt-toolbar [data-priority]');
      if (prioBtn) { state.priority = prioBtn.dataset.priority; View.render(); return; }

      const clearBtn = target.closest('[data-clear-filter]');
      if (clearBtn) { this.clearFilters(clearBtn.dataset.clearFilter); return; }

      const qd = target.closest('[data-quick-date]');
      if (qd) { TaskForm.quickDate(qd.dataset.quickDate); return; }

      const themeBtn = target.closest('[data-theme-choice]');
      if (themeBtn) { Theme.set(themeBtn.dataset.themeChoice); return; }

      const pill = target.closest('#dt-next-reminder');
      if (pill) { const t = getTask(pill.dataset.id); if (t) TaskForm.open({ task: t }); return; }

      const actionEl = target.closest('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;
      const li = actionEl.closest('.dt-task');
      const task = li ? getTask(li.dataset.id) : null;

      switch (action) {
        case 'toggle-complete':
          if (!task) break;
          if (task.is_completed) Actions.restore(task); else Actions.complete(task, li);
          break;
        case 'edit':
          if (task && typeof task.id === 'number') TaskForm.open({ task });
          break;
        case 'toggle-favorite': Actions.toggleFavorite(task); break;
        case 'open-menu':
          if (!task || typeof task.id !== 'number') break;
          if (Menu.isOpen() && Menu.anchor === actionEl) Menu.close(); else Menu.open(task, actionEl);
          break;
        case 'new-task': TaskForm.open({ preset: this.presetFromView() }); break;
        case 'focus-quickadd': $('#dt-quickadd-input').focus(); break;
        case 'close-modal': Modal.close(actionEl.closest('.dt-modal')); break;
        case 'delete-from-modal': { const t = getTask(TaskForm.editingId); if (t) Actions.remove(t); break; }
        case 'restore-from-modal': { const t = getTask(TaskForm.editingId); Modal.close(TaskForm.modal); if (t) Actions.restore(t); break; }
        case 'toggle-quick-extras': {
          const ex = $('#dt-quickadd-extras');
          ex.hidden = !ex.hidden;
          actionEl.setAttribute('aria-expanded', String(!ex.hidden));
          if (!ex.hidden) { fillCategorySelects(); syncDateDependents($('#dt-quickadd')); }
          break;
        }
        case 'toggle-theme': Theme.toggle(); break;
        case 'toggle-search': {
          const wrap = $('#dt-search-wrap');
          if (wrap.classList.contains('is-open') && !state.search) wrap.classList.remove('is-open'); else this.openSearch();
          break;
        }
        case 'toggle-sort':
          state.sort = state.sort === 'manual' ? 'smart' : 'manual';
          Store.set('sort', state.sort);
          View.render();
          Toast.show(state.sort === 'manual' ? 'Manual order: drag tasks by the handle' : 'Smart sort: overdue, today, upcoming, then undated');
          break;
        case 'open-sidebar': this.openSidebar(); break;
        case 'close-sidebar': this.closeSidebar(); break;
        case 'open-settings': this.closeSidebar(); Settings.open(); break;
        case 'manage-categories': this.closeSidebar(); Settings.open('categories'); break;
        case 'add-category': Settings.addCategory(); break;
        case 'remove-category': actionEl.closest('li').remove(); break;
        case 'save-categories': Settings.saveCategories(actionEl); break;
        case 'test-notification': Reminders.test(); break;
        case 'retry-load': this.loadTasks(); break;
        case 'sign-out': this.closeSidebar(); Auth.signOut(); break;
        default: break;
      }
    },

    onKeydown(e) {
      if (e.key === 'Escape') {
        if (Menu.isOpen()) { e.preventDefault(); const a = Menu.anchor; Menu.close(); if (a) a.focus(); return; }
        if (Modal.top()) { e.preventDefault(); Modal.close(); return; }
        if (root.classList.contains('is-sidebar-open')) { this.closeSidebar(); return; }
        const s = $('#dt-search');
        if (document.activeElement === s) {
          if (s.value) { s.value = ''; state.search = ''; View.render(); } else { s.blur(); $('#dt-search-wrap').classList.remove('is-open'); }
          return;
        }
        if (document.activeElement === $('#dt-quickadd-input')) $('#dt-quickadd-input').blur();
        return;
      }
      if (root.dataset.dtAuth !== 'signed-in') return; // no shortcuts on the sign-in screen
      if (e.key === 'Tab' && Modal.top()) { Modal.trap(e); return; }

      // Keyboard activation for the task body (role=button).
      if ((e.key === 'Enter' || e.key === ' ') && e.target.classList && e.target.classList.contains('dt-task__main')) {
        e.preventDefault();
        const t = getTask(e.target.closest('.dt-task').dataset.id);
        if (t && typeof t.id === 'number') TaskForm.open({ task: t });
        return;
      }
      // Ctrl/Cmd+Enter in the notes textarea saves the form.
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.target.closest && e.target.closest('#dt-task-form')) {
        e.preventDefault();
        TaskForm.form.requestSubmit();
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      if (isTyping(e.target) || Modal.top() || Menu.isOpen()) return;
      if (!root.isConnected || root.getClientRects().length === 0) return;

      if (e.key === 'n' || e.key === 'N') {
        e.preventDefault();
        if (e.shiftKey) TaskForm.open({ preset: this.presetFromView() });
        else $('#dt-quickadd-input').focus();
      } else if (e.key === '/') {
        e.preventDefault();
        this.openSearch();
      }
    },

    bind() {
      root.addEventListener('click', (e) => this.onClick(e));
      document.addEventListener('keydown', (e) => this.onKeydown(e));
      document.addEventListener('click', (e) => { if (Menu.isOpen() && !root.contains(e.target)) Menu.close(); });
      window.addEventListener('resize', () => Menu.close());
      root.addEventListener('scroll', () => Menu.close(), true);

      $('#dt-quickadd').addEventListener('submit', (e) => Actions.quickAdd(e));
      $('#dt-quickadd').addEventListener('change', (e) => { if (e.target.name === 'due_date') syncDateDependents($('#dt-quickadd')); });
      TaskForm.form.addEventListener('submit', (e) => TaskForm.submit(e));
      TaskForm.form.addEventListener('input', (e) => { if (e.target.name === 'due_date') syncDateDependents(TaskForm.form); });
      TaskForm.form.addEventListener('change', (e) => { if (e.target.name === 'due_date') syncDateDependents(TaskForm.form); });

      const search = $('#dt-search');
      const onSearch = debounce(() => {
        state.search = search.value.trim();
        View.render();
        this.serverSearch();
      }, 120);
      search.addEventListener('input', onSearch);
      $('#dt-filter-category').addEventListener('change', (e) => { state.category = e.target.value; View.render(); });

      View.list.addEventListener('pointerdown', (e) => {
        const handle = e.target.closest('[data-drag-handle]');
        if (handle) Drag.start(e, handle);
      });

      document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        Reminders.tick();
        if (state.loaded && Date.now() - state.lastLoad > 2 * 60000 && !Drag.active) this.loadTasks({ silent: true });
      });

      Settings.bind();
    },

    layout() {
      const update = () => {
        const w = root.getBoundingClientRect().width || window.innerWidth;
        const size = w < 760 ? 'sm' : (w < 1080 ? 'md' : 'lg');
        if (root.dataset.dtSize !== size) {
          root.dataset.dtSize = size;
          if (size !== 'sm') this.closeSidebar();
        }
      };
      root.classList.add('dt-app--fullscreen');
      if ('ResizeObserver' in window) new ResizeObserver(update).observe(root);
      window.addEventListener('resize', update);
      update();
    },

    timers: [],

    /** Called after a successful sign-in (or a remembered one). */
    async start(me) {
      CFG.user = me.user || { name: '' };
      CFG.site = Object.assign({}, CFG.site, me.site || {});
      CFG.serverVersion = me.version || '';
      Clock.init();
      state.tasks = new Map();
      state.loaded = false;
      root.dataset.dtAuth = 'signed-in';
      View.render();

      await Promise.all([this.loadCategories(), this.loadTasks()]);
      View.render();
      Reminders.start();

      this.stop(true);
      // Re-render once a minute so "soon"/"overdue" states and the greeting stay fresh.
      this.timers.push(setInterval(() => { if (!Drag.active && !Menu.isOpen()) View.render(); }, 60000));
      // Background sync every 5 minutes (multi-device).
      this.timers.push(setInterval(() => {
        if (!document.hidden && !Drag.active && !Modal.top()) this.loadTasks({ silent: true });
      }, 5 * 60000));
    },

    /** Stop timers (sign-out / expired). keepState: only clear timers. */
    stop(keepState) {
      this.timers.forEach(clearInterval);
      this.timers = [];
      if (keepState) return;
      clearInterval(Reminders.timer);
      Menu.close();
      state.tasks = new Map();
      state.loaded = false;
      $('#dt-reminders').innerHTML = '';
    },

    async boot() {
      this.layout();
      Theme.init();
      this.bind();
      Clock.init();
      $('#dt-auth-form').addEventListener('submit', (e) => Auth.submit(e));

      if (!CFG.restUrl) {
        Auth.show('signed-out', 'DevTasks is not configured yet. Set wordpressUrl in config.js and redeploy.');
        $('#dt-auth-submit').disabled = true;
        return;
      }
      if (!Auth.token()) { Auth.show('signed-out'); return; }

      Auth.show('checking');
      try {
        const me = await Api.me(Auth.token());
        await this.start(me);
      } catch (err) {
        if (err.status === 401 || err.status === 403) {
          Auth.show('signed-out', await Auth.diagnose(err, Auth.token()));
          Auth.clear();
        } else {
          // Offline or server error: keep the saved sign-in and let the user retry.
          Auth.show('signed-out', `${err.message}\nYour sign-in is saved; press Sign in to retry.`);
          const f = $('#dt-auth-form').elements;
          f.username.value = Auth.user();
        }
      }
    },
  };

  App.boot();
})();
