# DevTasks — Personal Developer Task & Reminder Dashboard

A fast, minimal task and reminder app for capturing coding tasks, bugs, ideas and things to learn.

**Headless architecture:**

| Part | Where it runs | What it is |
|---|---|---|
| **Backend** | Your WordPress site (Code Snippets) | `php/devtasks-wordpress.php`: a MySQL table, a REST API at `/wp-json/devtasks/v1/`, and WP-Cron e-mail reminders. It contains no HTML, CSS or JS. |
| **Frontend** | Render (static site) | `frontend/`: vanilla HTML, CSS and JS that calls the API from its own domain. |

You sign in with a **WordPress Application Password**, a core WordPress feature since 5.6. No extra plugins are needed.

Setup steps are in **[installation-guide.md](installation-guide.md)**.

---

## Features

| Area | What you get |
|---|---|
| **Quick capture** | "What do you need to remember?" field. Enter saves with only a title, clears the field and keeps focus. An optional *Details* row adds a date, time, category, priority or favorite. |
| **Views** | All Tasks, Inbox (no date and no category), Today, Upcoming, Overdue, No Date, Favorites and Completed, each with a live count. |
| **Dashboard** | Greeting, the date in your site's timezone, and summary cards (due today, upcoming, overdue, completed) that update after every change. |
| **Dates** | A task can have no date, a date only, or a date and time. Dates are never auto-assigned. Labels read like *Today, 6:00 PM*, *Tomorrow*, *Fri* or *Dec 12, 10:30 AM*, always in the **WordPress site timezone**. |
| **Reminders** | In-app reminder cards and opt-in browser notifications. You can set a lead time and a reminder time for date-only tasks. The header shows the next reminder, and tasks due within 60 minutes or overdue are highlighted. Reminders are never repeated across tabs or devices. Optional **e-mail reminders via WP-Cron** still arrive when the browser is closed. |
| **Snooze / reschedule** | Later today (+3 h), Tomorrow, Next week, *Remind me in 10 minutes*, or any date/time you pick. |
| **Completion** | Animated check, strikethrough, completion timestamp, and a move to Completed, with **Undo**. |
| **Recurring** | Daily, weekly or monthly. Completing one creates the next occurrence, and Undo removes it again. |
| **Organisation** | Editable colour categories, Low/Medium/High priority, favorites, and notes with a preview. |
| **Sorting** | *Smart sort* (overdue → today → upcoming → undated, grouped) or *Manual order*, set by drag and drop and saved to the database. |
| **Search & filters** | Search covers titles and notes, and combines with the view, category and priority filters. |
| **UX** | Dark theme by default, plus light and system themes. Responsive on desktop, tablet and mobile, with toasts, loading/empty/error states and keyboard shortcuts (`N`, `Shift+N`, `/`, `Esc`, `Enter`). |

---

## Project structure

```
devtasks/
├── README.md
├── installation-guide.md
├── render.yaml                   ← Render Blueprint (static site)
├── php/
│   └── devtasks-wordpress.php    ← backend: paste into Code Snippets
├── frontend/                     ← published to Render
│   ├── index.html
│   ├── config.js                 ← set your WordPress URL here
│   ├── css/devtasks.css
│   └── js/devtasks.js
└── assets/
    └── icons/devtasks-icon.svg   ← copied into the site at build time
```

---

## Architecture

```
Browser ── https://devtasks.onrender.com  (static files from Render)
   │
   │  fetch()  Authorization: Basic base64(username:application-password)
   │           credentials: 'omit' (no cookies), JSON bodies
   ▼
https://your-wordpress-site.com/wp-json/devtasks/v1/…
   │  CORS: only origins listed in DEVTASKS_ALLOWED_ORIGINS
   │  WordPress core validates the Application Password → current user
   │  permission_callback: logged in + capability; every query scoped to that user
   ▼
MySQL {prefix}devtasks  +  user meta (categories, e-mail settings)
   ▲
WP-Cron (every 5 min while anyone has e-mail reminders on) → wp_mail()
```

### Authentication

- In WordPress, go to **Users → Profile → Application Passwords** and create one, for example "DevTasks".
- The frontend checks the credentials against `GET /me`. It stores them in `localStorage` ("Keep me signed in") or in `sessionStorage` (cleared when the tab closes). *Sign out* deletes them.
- An Application Password is a random 24-character token, so it can't practically be guessed. It only works for API requests (not wp-admin), and you can revoke it any time in your profile. If it's revoked, the app returns you to the sign-in screen.
- Your normal WordPress password is never used or stored.
- If sign-in fails, the app calls the public `GET /ping` endpoint to tell you exactly why: wrong password, Application Passwords disabled or HTTPS missing, your host stripping the `Authorization` header, or an origin that isn't allowed.

### Database: `{$wpdb->prefix}devtasks`

| Column | Type | Notes |
|---|---|---|
| `id` | BIGINT UNSIGNED PK AI | |
| `user_id` | BIGINT UNSIGNED | Always taken from the authenticated user, never from input |
| `title` | VARCHAR(500) | Required |
| `notes` | TEXT NULL | |
| `due_date` / `due_time` | DATE / TIME NULL | Site-local; a time requires a date |
| `timezone` | VARCHAR(64) | Site timezone at creation |
| `category` | VARCHAR(60) | Slug of one of the user's categories, or `''` |
| `priority` | TINYINT | 1 low, 2 medium, 3 high |
| `is_completed`, `completed_at` | TINYINT, DATETIME | |
| `is_favorite` | TINYINT | |
| `recurrence` | VARCHAR(10) | `''`, `daily`, `weekly` or `monthly` |
| `spawned_id` | BIGINT NULL | Next occurrence created on completion (removed on undo) |
| `snoozed_until`, `notification_sent_at`, `email_sent_at` | DATETIME NULL | Reminder state |
| `sort_order` | INT | Manual order |
| `created_at`, `updated_at` | DATETIME | |

Indexes: `(user_id, is_completed)`, `(user_id, due_date, due_time)`, `(user_id, sort_order)` and `(is_completed, email_sent_at, due_date)`. The table is created and upgraded with `dbDelta()`, with the installed version stored in the `devtasks_db_version` option.

### REST API: `/wp-json/devtasks/v1/`

| Method | Route | Purpose |
|---|---|---|
| GET | `/ping` | Public health check (no user data) |
| GET | `/me` | Current user and site settings (timezone, week start, time format) |
| GET | `/tasks?status=&search=` | Active tasks plus the 300 most recent completed |
| POST | `/tasks` | Create a task (only `title` is required) |
| GET | `/tasks/search?q=` | Search titles and notes |
| GET / PUT / PATCH / DELETE | `/tasks/{id}` | Read, partially update or delete a task |
| POST | `/tasks/{id}/complete` · `/undo` · `/snooze` · `/notified` | Task actions |
| POST | `/tasks/reorder` | `{ids: [...]}` |
| GET / PUT | `/categories` · `/settings` | Per-user categories and e-mail reminder settings |

### Security

- Every route except `/ping` requires an authenticated user with the `devtasks_capability` (default `read`).
- CORS allows only the origins in `DEVTASKS_ALLOWED_ORIGINS`. Requests from other origins are refused with a 403 and get no CORS header, and cross-origin cookies are never allowed.
- Cookie-authenticated requests (same domain) still require a `wp_rest` nonce for writes.
- All SQL is prepared, with `esc_like` for search. Every query filters by the current user, and another user's task returns **404**.
- Input is validated strictly (dates, times, enums, categories, lengths). Output is escaped in the frontend, so titles like `<Header>` display safely.
- The frontend loads no third-party scripts, and Render sends `X-Frame-Options: DENY`, `nosniff` and a strict referrer policy.

---

## Reminders: what works and what can't

| Situation | Reminder? |
|---|---|
| App open (focused or in a background tab) | ✅ In-app card, plus a browser notification if enabled (needs HTTPS, which Render provides) |
| Browser closed or computer asleep | ❌ JavaScript can't run, so use **e-mail reminders** (WP-Cron) |
| E-mail reminders on | ✅ Sent by WordPress for tasks with a due time. Timing depends on WP-Cron (see the installation guide). |

---

## Customising

```php
// Only administrators can use the API:
add_filter( 'devtasks_capability', fn() => 'manage_options' );
// Starter categories for new users:
add_filter( 'devtasks_default_categories', fn() => [ [ 'slug' => 'client', 'name' => 'Client', 'color' => '#4fb3d9' ] ] );
// Extra allowed origins (in addition to DEVTASKS_ALLOWED_ORIGINS):
add_filter( 'devtasks_allowed_origins', fn( $o ) => array_merge( $o, [ 'http://localhost:5500' ] ) );
```

Colours live in CSS variables at the top of `frontend/css/devtasks.css` (`--dt-accent`, `--dt-bg` and so on). Commit and push to redeploy on Render.

## Requirements

WordPress 6.0+ on **HTTPS**, PHP 7.4+, MySQL 5.7+ / MariaDB 10.3+, the Code Snippets plugin, and a free Render account. Tested with WordPress 6.8, PHP 8.3, MariaDB 10.11 and current Chrome.
#   d e v t a s k s  
 