# DevTasks — Installation Guide

There are three parts, about 15 minutes in total:

1. **WordPress**: add the API snippet.
2. **Render**: deploy the frontend.
3. **Connect them**: allow the Render URL and sign in.

---

## Part 1: WordPress backend (Code Snippets)

### 1.1 Add the snippet

1. In WordPress admin, go to **Snippets → Add New** and title it `DevTasks API`.
2. Open `php/devtasks-wordpress.php`, select all, copy, and paste it into the code box.
   - Don't add a `<?php` line; Code Snippets supplies it.
3. Choose **Run snippet everywhere**. The API runs on REST requests and WP-Cron, not on normal pages.
4. Click **Save Changes and Activate**.

The snippet creates the table `{prefix}devtasks` on first run. Leave `DEVTASKS_ALLOWED_ORIGINS` empty for now; you'll fill it in during Part 3.

> If you added the earlier DevTasks snippet (the one with the shortcode), delete or deactivate it first. Only one DevTasks snippet should be active. Your existing tasks are kept, because both versions use the same table.

### 1.2 Check the API is live

Open `https://YOUR-SITE.com/wp-json/devtasks/v1/ping` in a browser. You should see something like:

```json
{"ok":true,"version":"1.1.0","https":true,"app_passwords":true, ...}
```

- `app_passwords: false` means Application Passwords are unavailable. Your site must be on **HTTPS**, and a security plugin may have turned them off (in Wordfence: *Login Security → Settings → Disable application passwords*; switch that off).
- A 404 means the snippet isn't active, or permalinks need refreshing. Go to **Settings → Permalinks** and click **Save**.

### 1.3 Create your Application Password

1. Go to **Users → Profile** and scroll to **Application Passwords**.
2. Enter a name such as `DevTasks` and click **Add New Application Password**.
3. Copy the 24-character password it shows; WordPress shows it only once. Spaces don't matter.

This password works only for the API, not for logging in to wp-admin. You can revoke it from the same screen at any time.

---

## Part 2: Frontend on Render

Render deploys from a Git repository, so the frontend needs to be on GitHub (or GitLab or Bitbucket).

### 2.1 Set your WordPress URL

Edit `frontend/config.js`:

```js
window.DEVTASKS_CONFIG = {
  wordpressUrl: 'https://zenirox.com',   // ← your WordPress site, https, no trailing slash
  restUrl: '',
  defaultTheme: 'dark'
};
```

I pre-filled `https://zenirox.com` from the path in your error screenshot. Change it if your WordPress site is at a different address (for example `https://www.zenirox.com` or a subdomain).

`config.js` contains no secrets, so it's safe to commit.

### 2.2 Push to GitHub

Create a new repository (it can be **private**) and push the whole `devtasks` folder as the repository root:

```bash
cd devtasks
git init
git add .
git commit -m "DevTasks"
git branch -M main
git remote add origin https://github.com/YOUR-USER/devtasks.git
git push -u origin main
```

### 2.3 Create the static site on Render

**Option A: Blueprint (uses `render.yaml`)**
1. In Render, go to **New → Blueprint**, connect GitHub and pick the repository.
2. Click **Apply**. Render creates a static site called `devtasks`.

**Option B: by hand**
1. In Render, go to **New → Static Site** and pick the repository.
2. **Build command:** `mkdir -p frontend/assets && cp -r assets/icons frontend/assets/`
3. **Publish directory:** `frontend`
4. Click **Create Static Site**.

After a minute you'll get a URL like `https://devtasks-abcd.onrender.com`. Static sites on Render's free plan don't sleep, so the app opens instantly.

> Optional: add your own domain (for example `tasks.zenirox.com`) under the site's **Settings → Custom Domains**. If you do, use that domain in step 3.1 instead.

---

## Part 3: Connect and sign in

### 3.1 Allow your Render URL in WordPress

Edit the snippet and set the origin near the top. It's the scheme plus host, with **no trailing slash and no path**:

```php
define( 'DEVTASKS_ALLOWED_ORIGINS', 'https://devtasks-abcd.onrender.com' );
define( 'DEVTASKS_APP_URL', 'https://devtasks-abcd.onrender.com/' ); // link used in reminder e-mails
```

Separate several origins with commas, for example to add a custom domain:
`'https://devtasks-abcd.onrender.com,https://tasks.zenirox.com'`

Save the snippet.

### 3.2 Sign in

Open your Render URL and enter your **WordPress username** and the **Application Password** from step 1.3. Leave *Keep me signed in on this device* ticked on your own computer.

If something's wrong, the sign-in screen tells you the cause; see Troubleshooting below.

### 3.3 Reminders

In the app, open **Settings & reminders**:

- **In-app reminders** are on by default.
- **Browser notifications**: turn this on and allow the browser prompt (it works because Render serves HTTPS).
- **E-mail reminders** are sent by WordPress through WP-Cron, so they work even when the browser is closed. Your site must be able to send e-mail; an SMTP plugin is recommended.

For on-time e-mails on a quiet site, replace visitor-triggered WP-Cron with a real cron job:

1. Add `define( 'DISABLE_WP_CRON', true );` to `wp-config.php`.
2. In hPanel / cPanel → **Cron Jobs**, run this every 5 minutes:
   `wget -q -O - "https://zenirox.com/wp-cron.php?doing_wp_cron" >/dev/null 2>&1`

---

## Testing checklist

**Basics**
- [ ] `/wp-json/devtasks/v1/ping` returns `ok: true` and `app_passwords: true`.
- [ ] The Render URL shows the sign-in screen. Your normal WordPress password is **rejected**, and the Application Password signs you in.
- [ ] Reloading keeps you signed in. **Sign out** returns you to the sign-in screen.

**Tasks**
- [ ] Quick-add `Fix header overflow` and press Enter. It saves with no date, the field clears and stays focused.
- [ ] Details → tomorrow → Add shows **Tomorrow** and appears in Upcoming.
- [ ] Today + a time 20 minutes from now shows **Today, h:mm PM · in 20 min** with the amber highlight and a header reminder pill.
- [ ] Edit, complete (strikethrough, moves to Completed), **Undo**, delete (with a confirm dialog), favorite, snooze, priority.
- [ ] Complete a weekly task. A next occurrence is created, and Undo removes it.
- [ ] Search (`/`), the priority and category filters, manual drag order (survives a reload), and the categories editor.
- [ ] On a phone: drawer nav, 2×2 stats, + button, bottom-sheet form.

**Reminders**
- [ ] Settings → *Send test reminder* works. With browser notifications on, a system notification appears.
- [ ] A task due 3 minutes from now with *5 minutes before* reminds immediately, once only.

**Security**
- [ ] `https://YOUR-SITE.com/wp-json/devtasks/v1/tasks` in a normal browser tab returns **401** (no Application Password).
- [ ] Sign in to the app as a second WordPress user (with their own Application Password). They see only their own tasks.
- [ ] Revoke the Application Password in WordPress. The app's next action returns to sign-in with "no longer valid".
- [ ] The browser console on another website shows a CORS error for
      `fetch('https://YOUR-SITE.com/wp-json/devtasks/v1/ping')`, because only your Render origin is allowed.

---

## Troubleshooting

| Message or symptom | Fix |
|---|---|
| **"Wrong username or Application Password"** | Use the generated Application Password, not your login password. The username is your WordPress *username* (not your e-mail). |
| **"…the web server is removing the Authorization header"** | Your host strips the header before it reaches PHP. Add this line near the top of WordPress's `.htaccess` (inside `<IfModule mod_rewrite.c>`, after `RewriteEngine On`): `RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]` |
| **"Application Passwords are not available"** | The site must be on HTTPS. Check security plugins (Wordfence, iThemes/Solid, All-In-One Security) for a "disable application passwords" option. |
| **"Can't reach …" / CORS error in the console** | Check `wordpressUrl` in `config.js` (https, exact domain, www or not), and that `DEVTASKS_ALLOWED_ORIGINS` contains your exact Render URL with no trailing slash. Cloudflare or security plugins can also block `/wp-json/`. |
| **"This site is not allowed to use the DevTasks API"** | Add the Render URL to `DEVTASKS_ALLOWED_ORIGINS` and save the snippet. |
| **"The DevTasks API was not found"** | The snippet is inactive or set to the wrong scope. Use *Run snippet everywhere*, then **Settings → Permalinks → Save**. |
| Edits or deletes fail with 403/405 | Your host blocks PUT/DELETE. The app automatically retries with POST + `X-HTTP-Method-Override` and remembers that. If it still fails, check your firewall/ModSecurity rules. |
| Times are off | **Settings → General → Timezone** in WordPress: pick a city (for example *Kolkata*). The app always uses the site timezone. |
| Render deploy shows a blank or 404 page | The publish directory must be `frontend`. Check the build log for the copy command. |
| Changed `config.js` but nothing happened | Commit, push, wait for Render to redeploy, then hard-refresh (Ctrl+Shift+R). |
| Notifications on Android Chrome | Android requires service-worker notifications, so you get in-app cards instead. E-mail reminders work everywhere. |

## Local development

Serve the `frontend/` folder with any static server, for example `npx serve frontend` or `python -m http.server 5500 -d frontend`. Then add that origin, such as `http://localhost:5500`, to `DEVTASKS_ALLOWED_ORIGINS` (comma-separated). The WordPress side still needs HTTPS for Application Passwords.

## Uninstall

Delete the snippet and the Render site, and revoke the Application Password. To remove the data, run this in phpMyAdmin:

```sql
DROP TABLE wp_devtasks;
DELETE FROM wp_options  WHERE option_name = 'devtasks_db_version';
DELETE FROM wp_usermeta WHERE meta_key LIKE 'devtasks\_%';
```
