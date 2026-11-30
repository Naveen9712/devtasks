/*
 * DevTasks frontend configuration.
 * Edit, commit and redeploy. No secrets belong here: each user signs in
 * with their own WordPress Application Password in the app.
 */
window.DEVTASKS_CONFIG = {
  // Your WordPress site where the "DevTasks API" snippet is active.
  // Must be https:// (Application Passwords require HTTPS). No trailing slash.
  wordpressUrl: 'https://zenirox.com',

  // Optional: only if your site does NOT use pretty permalinks, set the
  // full REST base, e.g. 'https://zenirox.com/?rest_route=/devtasks/v1/'.
  restUrl: '',

  // Theme used until you pick one in the app: 'dark' | 'light' | 'system'.
  defaultTheme: 'dark'
};
