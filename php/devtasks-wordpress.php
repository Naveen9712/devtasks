/**
 * DevTasks — headless WordPress backend (REST API)
 * =========================================================================
 * Version:      1.1.0
 * Requires:     WordPress 6.0+, PHP 7.4+, MySQL 5.7+ / MariaDB 10.3+, HTTPS
 *
 * This snippet is the BACKEND ONLY: database, REST API and e-mail reminders.
 * The frontend (HTML/CSS/JS) is a separate static site, e.g. on Render, that
 * calls this API with a WordPress Application Password.
 *
 * HOW TO INSTALL (Code Snippets plugin)
 * -------------------------------------------------------------------------
 * 1. Snippets → Add New → title "DevTasks API".
 * 2. Paste this ENTIRE file. (No opening PHP tag; Code Snippets adds it.)
 * 3. Set DEVTASKS_ALLOWED_ORIGINS below to your frontend URL.
 * 4. Choose "Run snippet everywhere" → "Save Changes and Activate".
 *
 * Using it as an mu-plugin instead? Add an opening PHP tag on line 1 and put
 * the file in wp-content/mu-plugins/.
 *
 * WHAT THIS FILE CONTAINS
 * -------------------------------------------------------------------------
 *  - Custom table {prefix}devtasks (dbDelta + versioned upgrades)
 *  - REST API  /wp-json/devtasks/v1/  with per-user data isolation
 *  - Auth: WordPress Application Passwords (core feature, HTTPS required)
 *  - CORS for your frontend origin(s)
 *  - Task CRUD, complete/undo, recurrence, snooze, search, manual ordering
 *  - Per-user categories and settings (user meta)
 *  - Optional e-mail reminders via WP-Cron (work while the browser is closed)
 */

if ( ! defined( 'ABSPATH' ) ) {
	return; // Never run outside WordPress.
}

/* -------------------------------------------------------------------------
 * CONFIGURATION: edit these two values, then save the snippet.
 * ---------------------------------------------------------------------- */

// Frontend origin(s) allowed to call the API: scheme + host, no trailing
// slash, comma-separated. Example: 'https://devtasks.onrender.com'
// Leave empty ('') to allow any origin (still requires an Application Password).
if ( ! defined( 'DEVTASKS_ALLOWED_ORIGINS' ) ) {
	define( 'DEVTASKS_ALLOWED_ORIGINS', '' );
}

// Public URL of your frontend, used for the link in reminder e-mails.
// Empty = the first allowed origin (or your WordPress home URL).
if ( ! defined( 'DEVTASKS_APP_URL' ) ) {
	define( 'DEVTASKS_APP_URL', '' );
}

if ( ! class_exists( 'DevTasks_App' ) ) :

	/**
	 * Main application class. Everything is namespaced inside this class to
	 * avoid collisions with themes and other plugins/snippets.
	 */
	final class DevTasks_App {

		const VERSION        = '1.1.0';
		const DB_VERSION     = '1.0.0';
		const DB_OPTION      = 'devtasks_db_version';
		const REST_NS        = 'devtasks/v1';
		const CRON_HOOK      = 'devtasks_email_reminders';
		const CRON_SCHEDULE  = 'devtasks_five_minutes';
		const META_CATS      = 'devtasks_categories';
		const META_SETTINGS  = 'devtasks_settings';
		const META_EMAIL_ON  = 'devtasks_email_reminders'; // Flat flag so cron can query users cheaply.
		const MAX_TITLE      = 500;
		const MAX_NOTES      = 20000;
		const MAX_CATEGORIES = 30;
		const COMPLETED_LIMIT_DEFAULT = 300;

		/** @var array<int,string> */
		private static $priorities = array(
			1 => 'low',
			2 => 'medium',
			3 => 'high',
		);

		/** @var string[] */
		private static $recurrences = array( '', 'daily', 'weekly', 'monthly' );

		/** @var int[] Allowed e-mail reminder lead times (minutes). */
		private static $lead_options = array( 0, 5, 10, 15, 30, 60, 120 );

		/** @var DevTasks_App|null */
		private static $instance = null;

		/** @var bool Shortcode is rendered once per page. */
		private $rendered = false;

		/**
		 * Singleton bootstrap.
		 *
		 * @return DevTasks_App
		 */
		public static function instance() {
			if ( null === self::$instance ) {
				self::$instance = new self();
			}
			return self::$instance;
		}

		private function __construct() {
			// Code Snippets usually runs before `init`, but be safe either way.
			if ( did_action( 'init' ) ) {
				$this->maybe_upgrade_schema();
			} else {
				add_action( 'init', array( $this, 'maybe_upgrade_schema' ), 5 );
			}

			add_action( 'rest_api_init', array( $this, 'register_routes' ) );
			add_filter( 'rest_allowed_cors_headers', array( $this, 'cors_allowed_headers' ) );
			add_filter( 'rest_pre_serve_request', array( $this, 'cors_headers' ), 20, 3 );

			// phpcs:ignore WordPress.WP.CronInterval -- 5 minutes is intentional for reminders.
			add_filter( 'cron_schedules', array( $this, 'cron_schedules' ) );
			add_action( self::CRON_HOOK, array( $this, 'run_email_reminders' ) );
		}

		/* =====================================================================
		 * Helpers
		 * ================================================================== */

		/** @return string Fully-prefixed table name. */
		public static function table() {
			global $wpdb;
			return $wpdb->prefix . 'devtasks';
		}

		/**
		 * Capability required to use DevTasks. Defaults to `read` (any logged-in
		 * user, each with private data). Restrict it with:
		 *   add_filter( 'devtasks_capability', fn() => 'manage_options' );
		 *
		 * @return string
		 */
		private function capability() {
			return (string) apply_filters( 'devtasks_capability', 'read' );
		}

		/** @return DateTimeImmutable Current time in the site timezone. */
		private function now() {
			return current_datetime();
		}

		/** @return string Current site-local time as MySQL DATETIME. */
		private function now_mysql() {
			return $this->now()->format( 'Y-m-d H:i:s' );
		}

		/** @return string Today's date (site timezone), Y-m-d. */
		private function today() {
			return $this->now()->format( 'Y-m-d' );
		}

		/**
		 * Validate a Y-m-d date string.
		 *
		 * @param mixed $value Raw value.
		 * @return string|false Normalised date or false.
		 */
		private static function clean_date( $value ) {
			if ( ! is_string( $value ) || ! preg_match( '/^(\d{4})-(\d{2})-(\d{2})$/', $value, $m ) ) {
				return false;
			}
			if ( ! checkdate( (int) $m[2], (int) $m[3], (int) $m[1] ) ) {
				return false;
			}
			return $value;
		}

		/**
		 * Validate an H:i or H:i:s time string.
		 *
		 * @param mixed $value Raw value.
		 * @return string|false Normalised H:i:s or false.
		 */
		private static function clean_time( $value ) {
			if ( ! is_string( $value ) || ! preg_match( '/^(\d{2}):(\d{2})(?::(\d{2}))?$/', $value, $m ) ) {
				return false;
			}
			$h = (int) $m[1];
			$i = (int) $m[2];
			$s = isset( $m[3] ) ? (int) $m[3] : 0;
			if ( $h > 23 || $i > 59 || $s > 59 ) {
				return false;
			}
			return sprintf( '%02d:%02d:00', $h, $i );
		}

		/**
		 * Clean single-line text. Text is stored verbatim (minus invalid UTF-8
		 * and control characters) and escaped on output. Tags are deliberately
		 * NOT stripped: developer tasks often mention code such as "<Header>".
		 *
		 * @param mixed $value Raw value.
		 * @param int   $max   Max length.
		 * @return string
		 */
		private static function clean_line( $value, $max ) {
			$value = wp_check_invalid_utf8( (string) $value );
			$value = preg_replace( '/[\x00-\x1F\x7F]+/u', ' ', $value );
			$value = trim( preg_replace( '/\s{2,}/u', ' ', $value ) );
			return mb_substr( $value, 0, $max );
		}

		/**
		 * Clean multi-line text (notes). Keeps newlines and tabs.
		 *
		 * @param mixed $value Raw value.
		 * @param int   $max   Max length.
		 * @return string
		 */
		private static function clean_multiline( $value, $max ) {
			$value = wp_check_invalid_utf8( (string) $value );
			$value = str_replace( array( "\r\n", "\r" ), "\n", $value );
			$value = preg_replace( '/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u', '', $value );
			return mb_substr( trim( $value ), 0, $max );
		}

		/**
		 * Convert a DB row into the public API shape.
		 *
		 * @param object $row DB row.
		 * @return array
		 */
		private function format_task( $row ) {
			$prio = (int) $row->priority;
			return array(
				'id'                   => (int) $row->id,
				'title'                => (string) $row->title,
				'notes'                => (string) $row->notes,
				'due_date'             => $row->due_date ? (string) $row->due_date : null,
				'due_time'             => $row->due_time ? substr( (string) $row->due_time, 0, 5 ) : null,
				'timezone'             => (string) $row->timezone,
				'category'             => (string) $row->category,
				'priority'             => isset( self::$priorities[ $prio ] ) ? self::$priorities[ $prio ] : 'medium',
				'is_completed'         => (bool) (int) $row->is_completed,
				'completed_at'         => $row->completed_at ? (string) $row->completed_at : null,
				'is_favorite'          => (bool) (int) $row->is_favorite,
				'recurrence'           => (string) $row->recurrence,
				'snoozed_until'        => $row->snoozed_until ? (string) $row->snoozed_until : null,
				'notification_sent_at' => $row->notification_sent_at ? (string) $row->notification_sent_at : null,
				'sort_order'           => (int) $row->sort_order,
				'created_at'           => (string) $row->created_at,
				'updated_at'           => (string) $row->updated_at,
			);
		}

		/**
		 * Load a task that belongs to the current user.
		 *
		 * @param int $id Task ID.
		 * @return object|null
		 */
		private function load_task( $id ) {
			global $wpdb;
			$table = self::table();
			// phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared -- table name is internal.
			return $wpdb->get_row( $wpdb->prepare( "SELECT * FROM $table WHERE id = %d AND user_id = %d", $id, get_current_user_id() ) );
		}

		/**
		 * Load an owned task or return a 404 error. Tasks owned by someone else
		 * also return 404 so their existence is never revealed.
		 *
		 * @param WP_REST_Request $request Request.
		 * @return object|WP_Error
		 */
		private function owned_task_or_error( $request ) {
			$id = absint( $request['id'] );
			if ( $id < 1 ) {
				return new WP_Error( 'devtasks_invalid_id', __( 'Invalid task ID.' ), array( 'status' => 400 ) );
			}
			$row = $this->load_task( $id );
			if ( ! $row ) {
				return new WP_Error( 'devtasks_not_found', __( 'Task not found.' ), array( 'status' => 404 ) );
			}
			return $row;
		}

		/**
		 * Wrap a DB failure in a REST error without exposing SQL details.
		 *
		 * @return WP_Error
		 */
		private function db_error() {
			global $wpdb;
			if ( defined( 'WP_DEBUG' ) && WP_DEBUG && $wpdb->last_error ) {
				// phpcs:ignore WordPress.PHP.DevelopmentFunctions.error_log_error_log
				error_log( '[DevTasks] DB error: ' . $wpdb->last_error );
			}
			return new WP_Error( 'devtasks_db_error', __( 'A database error occurred. Please try again.' ), array( 'status' => 500 ) );
		}

		/* =====================================================================
		 * Database schema & upgrades
		 * ================================================================== */

		/**
		 * Install or upgrade the schema when the stored version differs.
		 * Runs on `init`; the option is autoloaded so this costs nothing once
		 * the schema is current.
		 */
		public function maybe_upgrade_schema() {
			$installed = get_option( self::DB_OPTION );
			if ( self::DB_VERSION === $installed ) {
				return;
			}
			// Simple lock so concurrent requests don't run dbDelta together.
			if ( get_transient( 'devtasks_schema_lock' ) ) {
				return;
			}
			set_transient( 'devtasks_schema_lock', 1, MINUTE_IN_SECONDS );

			$this->install_schema();
			$this->run_migrations( $installed ? (string) $installed : '0' );

			if ( $this->table_exists() ) {
				update_option( self::DB_OPTION, self::DB_VERSION, true );
			}
			delete_transient( 'devtasks_schema_lock' );
		}

		/** @return bool */
		private function table_exists() {
			global $wpdb;
			$table = self::table();
			return $table === $wpdb->get_var( $wpdb->prepare( 'SHOW TABLES LIKE %s', $wpdb->esc_like( $table ) ) );
		}

		/**
		 * Create/alter the table with dbDelta. dbDelta adds new columns and
		 * indexes automatically, so most schema changes only require editing
		 * this statement and bumping DB_VERSION.
		 */
		private function install_schema() {
			global $wpdb;
			require_once ABSPATH . 'wp-admin/includes/upgrade.php';

			$table   = self::table();
			$charset = $wpdb->get_charset_collate();

			// dbDelta formatting rules: one column per line, two spaces after
			// PRIMARY KEY, KEY instead of INDEX.
			$sql = "CREATE TABLE $table (
  id bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  user_id bigint(20) unsigned NOT NULL,
  title varchar(500) NOT NULL DEFAULT '',
  notes text NULL,
  due_date date NULL DEFAULT NULL,
  due_time time NULL DEFAULT NULL,
  timezone varchar(64) NOT NULL DEFAULT '',
  category varchar(60) NOT NULL DEFAULT '',
  priority tinyint(1) unsigned NOT NULL DEFAULT 2,
  is_completed tinyint(1) unsigned NOT NULL DEFAULT 0,
  completed_at datetime NULL DEFAULT NULL,
  is_favorite tinyint(1) unsigned NOT NULL DEFAULT 0,
  recurrence varchar(10) NOT NULL DEFAULT '',
  spawned_id bigint(20) unsigned NULL DEFAULT NULL,
  snoozed_until datetime NULL DEFAULT NULL,
  notification_sent_at datetime NULL DEFAULT NULL,
  email_sent_at datetime NULL DEFAULT NULL,
  sort_order int(11) NOT NULL DEFAULT 0,
  created_at datetime NOT NULL,
  updated_at datetime NOT NULL,
  PRIMARY KEY  (id),
  KEY user_completed (user_id,is_completed),
  KEY user_due (user_id,due_date,due_time),
  KEY user_sort (user_id,sort_order),
  KEY reminders (is_completed,email_sent_at,due_date)
) $charset;";

			dbDelta( $sql );
		}

		/**
		 * Data migrations that dbDelta can't express (renames, back-fills…).
		 * Each entry runs once when upgrading from a version lower than its key.
		 *
		 * @param string $from Previously installed version ('0' on fresh install).
		 */
		private function run_migrations( $from ) {
			global $wpdb;
			$table      = self::table();
			$migrations = array(
				// Normalise any legacy rows created before priority defaults existed.
				'1.0.0' => static function () use ( $wpdb, $table ) {
					// phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
					$wpdb->query( "UPDATE $table SET priority = 2 WHERE priority NOT IN (1,2,3)" );
				},
			);
			foreach ( $migrations as $version => $callback ) {
				if ( version_compare( $from, $version, '<' ) && $this->table_exists() ) {
					$callback();
				}
			}
		}

		/* =====================================================================
		 * Categories & settings (user meta)
		 * ================================================================== */

		/** @return array<int,array{slug:string,name:string,color:string}> */
		private static function default_categories() {
			return array(
				array( 'slug' => 'development', 'name' => 'Development', 'color' => '#7c8cff' ),
				array( 'slug' => 'bug-fix', 'name' => 'Bug Fix', 'color' => '#f2777a' ),
				array( 'slug' => 'new-feature', 'name' => 'New Feature', 'color' => '#5ccfa0' ),
				array( 'slug' => 'learning', 'name' => 'Learning', 'color' => '#e6b450' ),
				array( 'slug' => 'wordpress', 'name' => 'WordPress', 'color' => '#4fb3d9' ),
				array( 'slug' => 'personal', 'name' => 'Personal', 'color' => '#c594c5' ),
				array( 'slug' => 'idea', 'name' => 'Idea', 'color' => '#f99157' ),
				array( 'slug' => 'other', 'name' => 'Other', 'color' => '#8b95a7' ),
			);
		}

		/**
		 * @param int $user_id User.
		 * @return array
		 */
		private function get_user_categories( $user_id ) {
			$cats = get_user_meta( $user_id, self::META_CATS, true );
			if ( ! is_array( $cats ) || empty( $cats ) ) {
				return (array) apply_filters( 'devtasks_default_categories', self::default_categories() );
			}
			return array_values( $cats );
		}

		/**
		 * @param int $user_id User.
		 * @return string[]
		 */
		private function category_slugs( $user_id ) {
			return wp_list_pluck( $this->get_user_categories( $user_id ), 'slug' );
		}

		/**
		 * @param int $user_id User.
		 * @return array{email_reminders:bool,email_lead_minutes:int}
		 */
		private function get_user_settings( $user_id ) {
			$saved = get_user_meta( $user_id, self::META_SETTINGS, true );
			$saved = is_array( $saved ) ? $saved : array();
			return array(
				'email_reminders'    => ! empty( $saved['email_reminders'] ),
				'email_lead_minutes' => isset( $saved['email_lead_minutes'] ) ? (int) $saved['email_lead_minutes'] : 10,
			);
		}

		/* =====================================================================
		 * REST API
		 * ================================================================== */

		public function register_routes() {
			$id_arg = array(
				'id' => array(
					'type'              => 'integer',
					'required'          => true,
					'minimum'           => 1,
					'sanitize_callback' => 'absint',
				),
			);

			register_rest_route(
				self::REST_NS,
				'/tasks',
				array(
					array(
						'methods'             => WP_REST_Server::READABLE,
						'callback'            => array( $this, 'rest_list_tasks' ),
						'permission_callback' => array( $this, 'can_read' ),
						'args'                => array(
							'status'          => array(
								'type'    => 'string',
								'enum'    => array( 'all', 'active', 'completed' ),
								'default' => 'all',
							),
							'search'          => array(
								'type'              => 'string',
								'default'           => '',
								'sanitize_callback' => 'sanitize_text_field',
							),
							'completed_limit' => array(
								'type'    => 'integer',
								'default' => self::COMPLETED_LIMIT_DEFAULT,
								'minimum' => 1,
								'maximum' => 2000,
							),
						),
					),
					array(
						'methods'             => WP_REST_Server::CREATABLE,
						'callback'            => array( $this, 'rest_create_task' ),
						'permission_callback' => array( $this, 'can_write' ),
					),
				)
			);

			register_rest_route(
				self::REST_NS,
				'/tasks/search',
				array(
					'methods'             => WP_REST_Server::READABLE,
					'callback'            => array( $this, 'rest_search_tasks' ),
					'permission_callback' => array( $this, 'can_read' ),
					'args'                => array(
						'q' => array(
							'type'              => 'string',
							'required'          => true,
							'sanitize_callback' => 'sanitize_text_field',
						),
					),
				)
			);

			register_rest_route(
				self::REST_NS,
				'/tasks/reorder',
				array(
					'methods'             => WP_REST_Server::CREATABLE,
					'callback'            => array( $this, 'rest_reorder_tasks' ),
					'permission_callback' => array( $this, 'can_write' ),
				)
			);

			register_rest_route(
				self::REST_NS,
				'/tasks/(?P<id>\d+)',
				array(
					array(
						'methods'             => WP_REST_Server::READABLE,
						'callback'            => array( $this, 'rest_get_task' ),
						'permission_callback' => array( $this, 'can_read' ),
						'args'                => $id_arg,
					),
					array(
						'methods'             => WP_REST_Server::EDITABLE, // POST, PUT, PATCH.
						'callback'            => array( $this, 'rest_update_task' ),
						'permission_callback' => array( $this, 'can_write' ),
						'args'                => $id_arg,
					),
					array(
						'methods'             => WP_REST_Server::DELETABLE,
						'callback'            => array( $this, 'rest_delete_task' ),
						'permission_callback' => array( $this, 'can_write' ),
						'args'                => $id_arg,
					),
				)
			);

			$actions = array(
				'complete' => 'rest_complete_task',
				'undo'     => 'rest_undo_task',
				'snooze'   => 'rest_snooze_task',
				'notified' => 'rest_mark_notified',
			);
			foreach ( $actions as $action => $callback ) {
				register_rest_route(
					self::REST_NS,
					'/tasks/(?P<id>\d+)/' . $action,
					array(
						'methods'             => WP_REST_Server::CREATABLE,
						'callback'            => array( $this, $callback ),
						'permission_callback' => array( $this, 'can_write' ),
						'args'                => $id_arg,
					)
				);
			}

			register_rest_route(
				self::REST_NS,
				'/categories',
				array(
					array(
						'methods'             => WP_REST_Server::READABLE,
						'callback'            => array( $this, 'rest_get_categories' ),
						'permission_callback' => array( $this, 'can_read' ),
					),
					array(
						'methods'             => WP_REST_Server::EDITABLE,
						'callback'            => array( $this, 'rest_update_categories' ),
						'permission_callback' => array( $this, 'can_write' ),
					),
				)
			);

			register_rest_route(
				self::REST_NS,
				'/me',
				array(
					'methods'             => WP_REST_Server::READABLE,
					'callback'            => array( $this, 'rest_me' ),
					'permission_callback' => array( $this, 'can_read' ),
				)
			);

			register_rest_route(
				self::REST_NS,
				'/ping',
				array(
					'methods'             => WP_REST_Server::READABLE,
					'callback'            => array( $this, 'rest_ping' ),
					'permission_callback' => '__return_true',
				)
			);

			register_rest_route(
				self::REST_NS,
				'/settings',
				array(
					array(
						'methods'             => WP_REST_Server::READABLE,
						'callback'            => array( $this, 'rest_get_settings' ),
						'permission_callback' => array( $this, 'can_read' ),
					),
					array(
						'methods'             => WP_REST_Server::EDITABLE,
						'callback'            => array( $this, 'rest_update_settings' ),
						'permission_callback' => array( $this, 'can_write' ),
					),
				)
			);
		}

		/**
		 * Permission: logged-in user with the DevTasks capability.
		 *
		 * @param WP_REST_Request $request Request.
		 * @return true|WP_Error
		 */
		public function can_read( $request ) {
			$origin = get_http_origin();
			if ( $origin && ! self::origin_allowed( $origin ) ) {
				return new WP_Error( 'devtasks_origin_not_allowed', __( 'This site is not allowed to use the DevTasks API. Add it to DEVTASKS_ALLOWED_ORIGINS.' ), array( 'status' => 403 ) );
			}
			if ( ! is_user_logged_in() ) {
				return new WP_Error( 'devtasks_unauthorized', __( 'You must be logged in.' ), array( 'status' => 401 ) );
			}
			if ( ! current_user_can( $this->capability() ) ) {
				return new WP_Error( 'devtasks_forbidden', __( 'You are not allowed to use DevTasks.' ), array( 'status' => 403 ) );
			}
			return true;
		}

		/**
		 * Permission for writes: can_read + a valid `wp_rest` nonce.
		 * WordPress core already validates the nonce for cookie auth; we check
		 * it again explicitly so a missing nonce can never slip through.
		 * Requests authenticated with an Application Password (no cookies, so
		 * no CSRF risk) are allowed without a nonce for headless use.
		 *
		 * @param WP_REST_Request $request Request.
		 * @return true|WP_Error
		 */
		public function can_write( $request ) {
			$allowed = $this->can_read( $request );
			if ( true !== $allowed ) {
				return $allowed;
			}
			if ( function_exists( 'rest_get_authenticated_app_password' ) && rest_get_authenticated_app_password() ) {
				return true;
			}
			$nonce = $request->get_header( 'X-WP-Nonce' );
			if ( ! $nonce || ! wp_verify_nonce( $nonce, 'wp_rest' ) ) {
				return new WP_Error( 'devtasks_invalid_nonce', __( 'Your session has expired. Please reload the page.' ), array( 'status' => 403 ) );
			}
			return true;
		}

		/**
		 * Body params (JSON preferred, form-encoded fallback).
		 *
		 * @param WP_REST_Request $request Request.
		 * @return array
		 */
		private static function body( $request ) {
			$json = $request->get_json_params();
			if ( is_array( $json ) ) {
				return $json;
			}
			$body = $request->get_body_params();
			return is_array( $body ) ? $body : array();
		}

		/**
		 * Validate and sanitize task input for create (no $existing) or a
		 * partial update. Returns DB column => value.
		 *
		 * @param array       $in       Raw input.
		 * @param object|null $existing Existing row for updates.
		 * @return array|WP_Error
		 */
		private function prepare_task_data( array $in, $existing = null ) {
			$data     = array();
			$creating = null === $existing;
			$user_id  = get_current_user_id();

			// Title.
			if ( $creating || array_key_exists( 'title', $in ) ) {
				$title = self::clean_line( isset( $in['title'] ) ? $in['title'] : '', self::MAX_TITLE );
				if ( '' === $title ) {
					return new WP_Error( 'devtasks_title_required', __( 'A task needs a title.' ), array( 'status' => 400 ) );
				}
				$data['title'] = $title;
			}

			// Notes.
			if ( array_key_exists( 'notes', $in ) ) {
				$data['notes'] = self::clean_multiline( null === $in['notes'] ? '' : $in['notes'], self::MAX_NOTES );
			} elseif ( $creating ) {
				$data['notes'] = '';
			}

			// Due date. Empty/null clears it (and time + recurrence with it).
			$current_date = $existing ? $existing->due_date : null;
			$final_date   = $current_date;
			if ( array_key_exists( 'due_date', $in ) ) {
				if ( null === $in['due_date'] || '' === $in['due_date'] ) {
					$final_date         = null;
					$data['due_date']   = null;
					$data['due_time']   = null;
					$data['recurrence'] = '';
				} else {
					$date = self::clean_date( $in['due_date'] );
					if ( false === $date ) {
						return new WP_Error( 'devtasks_invalid_date', __( 'Due date must be in YYYY-MM-DD format.' ), array( 'status' => 400 ) );
					}
					$final_date       = $date;
					$data['due_date'] = $date;
				}
			}

			// Due time (requires a date — tasks are never auto-assigned a date).
			$current_time = $existing ? $existing->due_time : null;
			if ( array_key_exists( 'due_time', $in ) && ! ( array_key_exists( 'due_time', $data ) ) ) {
				if ( null === $in['due_time'] || '' === $in['due_time'] ) {
					$data['due_time'] = null;
				} else {
					$time = self::clean_time( $in['due_time'] );
					if ( false === $time ) {
						return new WP_Error( 'devtasks_invalid_time', __( 'Due time must be in HH:MM format.' ), array( 'status' => 400 ) );
					}
					if ( null === $final_date ) {
						return new WP_Error( 'devtasks_time_needs_date', __( 'Add a due date before setting a time.' ), array( 'status' => 400 ) );
					}
					$data['due_time'] = $time;
				}
			}

			// Recurrence (requires a date).
			if ( array_key_exists( 'recurrence', $in ) && ! array_key_exists( 'recurrence', $data ) ) {
				$rec = is_string( $in['recurrence'] ) ? strtolower( trim( $in['recurrence'] ) ) : '';
				if ( 'none' === $rec ) {
					$rec = '';
				}
				if ( ! in_array( $rec, self::$recurrences, true ) ) {
					return new WP_Error( 'devtasks_invalid_recurrence', __( 'Recurrence must be daily, weekly or monthly.' ), array( 'status' => 400 ) );
				}
				if ( '' !== $rec && null === $final_date ) {
					return new WP_Error( 'devtasks_recurrence_needs_date', __( 'Recurring tasks need a start date.' ), array( 'status' => 400 ) );
				}
				$data['recurrence'] = $rec;
			} elseif ( $creating ) {
				$data['recurrence'] = '';
			}

			// Category (must be one of the user's categories, or empty).
			if ( array_key_exists( 'category', $in ) ) {
				$cat = sanitize_key( (string) $in['category'] );
				if ( '' !== $cat && ! in_array( $cat, $this->category_slugs( $user_id ), true ) ) {
					return new WP_Error( 'devtasks_invalid_category', __( 'Unknown category.' ), array( 'status' => 400 ) );
				}
				$data['category'] = $cat;
			} elseif ( $creating ) {
				$data['category'] = '';
			}

			// Priority: low|medium|high or 1–3.
			if ( array_key_exists( 'priority', $in ) ) {
				$p = $in['priority'];
				if ( is_numeric( $p ) && isset( self::$priorities[ (int) $p ] ) ) {
					$data['priority'] = (int) $p;
				} else {
					$key = array_search( strtolower( (string) $p ), self::$priorities, true );
					if ( false === $key ) {
						return new WP_Error( 'devtasks_invalid_priority', __( 'Priority must be low, medium or high.' ), array( 'status' => 400 ) );
					}
					$data['priority'] = (int) $key;
				}
			} elseif ( $creating ) {
				$data['priority'] = 2;
			}

			// Favorite.
			if ( array_key_exists( 'is_favorite', $in ) ) {
				$data['is_favorite'] = rest_sanitize_boolean( $in['is_favorite'] ) ? 1 : 0;
			} elseif ( $creating ) {
				$data['is_favorite'] = 0;
			}

			// Reset reminder state when the schedule changes.
			$date_changed = array_key_exists( 'due_date', $data ) && $data['due_date'] !== $current_date;
			$time_changed = array_key_exists( 'due_time', $data ) && $data['due_time'] !== $current_time;
			if ( ! $creating && ( $date_changed || $time_changed ) ) {
				$data['notification_sent_at'] = null;
				$data['email_sent_at']        = null;
				$data['snoozed_until']        = null;
			}

			return $data;
		}

		/**
		 * Column formats for $wpdb insert/update.
		 *
		 * @param array $data Column => value.
		 * @return string[]
		 */
		private static function formats( array $data ) {
			$ints = array( 'user_id', 'priority', 'is_completed', 'is_favorite', 'sort_order', 'spawned_id' );
			$out  = array();
			foreach ( array_keys( $data ) as $col ) {
				$out[] = in_array( $col, $ints, true ) ? '%d' : '%s';
			}
			return $out;
		}

		/**
		 * Smallest sort_order minus one, so new tasks appear at the top in
		 * manual sort mode.
		 *
		 * @param int $user_id User.
		 * @return int
		 */
		private function next_top_sort_order( $user_id ) {
			global $wpdb;
			$table = self::table();
			// phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
			$min = $wpdb->get_var( $wpdb->prepare( "SELECT MIN(sort_order) FROM $table WHERE user_id = %d", $user_id ) );
			return null === $min ? 0 : (int) $min - 1;
		}

		/**
		 * GET /tasks — all active tasks + recent completed tasks.
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response
		 */
		public function rest_list_tasks( $request ) {
			return rest_ensure_response(
				$this->query_tasks(
					(string) $request['status'],
					(string) $request['search'],
					(int) $request['completed_limit']
				)
			);
		}

		/**
		 * GET /tasks/search?q= — search titles and notes.
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response
		 */
		public function rest_search_tasks( $request ) {
			return rest_ensure_response( $this->query_tasks( 'all', (string) $request['q'], self::COMPLETED_LIMIT_DEFAULT ) );
		}

		/**
		 * Shared task query.
		 *
		 * @param string $status          all|active|completed.
		 * @param string $search          Search term.
		 * @param int    $completed_limit Max completed tasks returned.
		 * @return array
		 */
		private function query_tasks( $status, $search, $completed_limit ) {
			global $wpdb;
			$table   = self::table();
			$user_id = get_current_user_id();

			$search_sql  = '';
			$search_args = array();
			$search      = trim( $search );
			if ( '' !== $search ) {
				$like        = '%' . $wpdb->esc_like( $search ) . '%';
				$search_sql  = ' AND (title LIKE %s OR notes LIKE %s)';
				$search_args = array( $like, $like );
			}

			$tasks = array();
			// phpcs:disable WordPress.DB.PreparedSQL.InterpolatedNotPrepared,WordPress.DB.PreparedSQLPlaceholders
			if ( 'completed' !== $status ) {
				$rows  = $wpdb->get_results(
					$wpdb->prepare(
						"SELECT * FROM $table WHERE user_id = %d AND is_completed = 0$search_sql ORDER BY sort_order ASC, id DESC",
						array_merge( array( $user_id ), $search_args )
					)
				);
				$tasks = array_map( array( $this, 'format_task' ), (array) $rows );
			}

			$completed_total = (int) $wpdb->get_var(
				$wpdb->prepare( "SELECT COUNT(*) FROM $table WHERE user_id = %d AND is_completed = 1", $user_id )
			);

			if ( 'active' !== $status ) {
				$rows  = $wpdb->get_results(
					$wpdb->prepare(
						"SELECT * FROM $table WHERE user_id = %d AND is_completed = 1$search_sql ORDER BY completed_at DESC, id DESC LIMIT %d",
						array_merge( array( $user_id ), $search_args, array( max( 1, $completed_limit ) ) )
					)
				);
				$tasks = array_merge( $tasks, array_map( array( $this, 'format_task' ), (array) $rows ) );
			}
			// phpcs:enable

			return array(
				'tasks' => $tasks,
				'meta'  => array(
					'completed_total' => $completed_total,
					'now'             => $this->now()->format( 'Y-m-d\TH:i:s' ),
					'timezone'        => wp_timezone_string(),
				),
			);
		}

		/**
		 * GET /tasks/{id}
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response|WP_Error
		 */
		public function rest_get_task( $request ) {
			$row = $this->owned_task_or_error( $request );
			if ( is_wp_error( $row ) ) {
				return $row;
			}
			return rest_ensure_response( array( 'task' => $this->format_task( $row ) ) );
		}

		/**
		 * POST /tasks — only `title` is required.
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response|WP_Error
		 */
		public function rest_create_task( $request ) {
			global $wpdb;
			$data = $this->prepare_task_data( self::body( $request ) );
			if ( is_wp_error( $data ) ) {
				return $data;
			}
			$user_id = get_current_user_id();
			$now     = $this->now_mysql();

			$data['user_id']      = $user_id; // Always from the session, never from input.
			$data['timezone']     = wp_timezone_string();
			$data['is_completed'] = 0;
			$data['sort_order']   = $this->next_top_sort_order( $user_id );
			$data['created_at']   = $now;
			$data['updated_at']   = $now;

			if ( false === $wpdb->insert( self::table(), $data, self::formats( $data ) ) ) {
				return $this->db_error();
			}
			$row      = $this->load_task( (int) $wpdb->insert_id );
			$response = rest_ensure_response( array( 'task' => $this->format_task( $row ) ) );
			$response->set_status( 201 );
			return $response;
		}

		/**
		 * PUT/PATCH /tasks/{id} — partial update.
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response|WP_Error
		 */
		public function rest_update_task( $request ) {
			global $wpdb;
			$row = $this->owned_task_or_error( $request );
			if ( is_wp_error( $row ) ) {
				return $row;
			}
			$data = $this->prepare_task_data( self::body( $request ), $row );
			if ( is_wp_error( $data ) ) {
				return $data;
			}
			if ( ! empty( $data ) ) {
				$data['updated_at'] = $this->now_mysql();
				$result             = $wpdb->update(
					self::table(),
					$data,
					array(
						'id'      => (int) $row->id,
						'user_id' => get_current_user_id(),
					),
					self::formats( $data ),
					array( '%d', '%d' )
				);
				if ( false === $result ) {
					return $this->db_error();
				}
			}
			return rest_ensure_response( array( 'task' => $this->format_task( $this->load_task( (int) $row->id ) ) ) );
		}

		/**
		 * DELETE /tasks/{id}
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response|WP_Error
		 */
		public function rest_delete_task( $request ) {
			global $wpdb;
			$row = $this->owned_task_or_error( $request );
			if ( is_wp_error( $row ) ) {
				return $row;
			}
			$deleted = $wpdb->delete(
				self::table(),
				array(
					'id'      => (int) $row->id,
					'user_id' => get_current_user_id(),
				),
				array( '%d', '%d' )
			);
			if ( ! $deleted ) {
				return $this->db_error();
			}
			return rest_ensure_response(
				array(
					'deleted' => true,
					'id'      => (int) $row->id,
				)
			);
		}

		/**
		 * Next occurrence strictly after today, preserving the day of month for
		 * monthly rules (Jan 31 → Feb 28/29 → Mar 31 is approximated by
		 * clamping to the month's last day).
		 *
		 * @param string $date  Current due date (Y-m-d).
		 * @param string $rule  daily|weekly|monthly.
		 * @param string $today Today (Y-m-d).
		 * @return string
		 */
		private static function next_occurrence( $date, $rule, $today ) {
			$tz     = new DateTimeZone( 'UTC' ); // Pure date math; no DST surprises.
			$cursor = new DateTimeImmutable( $date . ' 00:00:00', $tz );
			$anchor = (int) $cursor->format( 'j' );
			$limit  = 5000;
			do {
				switch ( $rule ) {
					case 'daily':
						$cursor = $cursor->modify( '+1 day' );
						break;
					case 'weekly':
						$cursor = $cursor->modify( '+7 days' );
						break;
					default: // monthly.
						$first  = $cursor->modify( 'first day of next month' );
						$day    = min( $anchor, (int) $first->format( 't' ) );
						$cursor = $first->setDate( (int) $first->format( 'Y' ), (int) $first->format( 'n' ), $day );
						break;
				}
				--$limit;
			} while ( $cursor->format( 'Y-m-d' ) <= $today && $limit > 0 );
			return $cursor->format( 'Y-m-d' );
		}

		/**
		 * POST /tasks/{id}/complete — completes the task; recurring tasks spawn
		 * their next occurrence (removed again if completion is undone).
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response|WP_Error
		 */
		public function rest_complete_task( $request ) {
			global $wpdb;
			$row = $this->owned_task_or_error( $request );
			if ( is_wp_error( $row ) ) {
				return $row;
			}
			if ( (int) $row->is_completed ) {
				return rest_ensure_response(
					array(
						'task' => $this->format_task( $row ),
						'next' => null,
					)
				); // Idempotent.
			}

			$table   = self::table();
			$user_id = get_current_user_id();
			$now     = $this->now_mysql();
			$next    = null;

			$wpdb->query( 'START TRANSACTION' );

			$spawned_id = null;
			if ( '' !== $row->recurrence && $row->due_date ) {
				$new = array(
					'user_id'      => $user_id,
					'title'        => $row->title,
					'notes'        => (string) $row->notes,
					'due_date'     => self::next_occurrence( $row->due_date, $row->recurrence, $this->today() ),
					'due_time'     => $row->due_time,
					'timezone'     => wp_timezone_string(),
					'category'     => $row->category,
					'priority'     => (int) $row->priority,
					'is_completed' => 0,
					'is_favorite'  => (int) $row->is_favorite,
					'recurrence'   => $row->recurrence,
					'sort_order'   => (int) $row->sort_order,
					'created_at'   => $now,
					'updated_at'   => $now,
				);
				if ( false === $wpdb->insert( $table, $new, self::formats( $new ) ) ) {
					$wpdb->query( 'ROLLBACK' );
					return $this->db_error();
				}
				$spawned_id = (int) $wpdb->insert_id;
			}

			$update = array(
				'is_completed' => 1,
				'completed_at' => $now,
				'spawned_id'   => $spawned_id,
				'updated_at'   => $now,
			);
			$ok     = $wpdb->update(
				$table,
				$update,
				array(
					'id'      => (int) $row->id,
					'user_id' => $user_id,
				),
				self::formats( $update ),
				array( '%d', '%d' )
			);
			if ( false === $ok ) {
				$wpdb->query( 'ROLLBACK' );
				return $this->db_error();
			}
			$wpdb->query( 'COMMIT' );

			if ( $spawned_id ) {
				$next = $this->format_task( $this->load_task( $spawned_id ) );
			}
			return rest_ensure_response(
				array(
					'task' => $this->format_task( $this->load_task( (int) $row->id ) ),
					'next' => $next,
				)
			);
		}

		/**
		 * POST /tasks/{id}/undo — restore to active. Removes the auto-generated
		 * next occurrence if it hasn't been completed yet.
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response|WP_Error
		 */
		public function rest_undo_task( $request ) {
			global $wpdb;
			$row = $this->owned_task_or_error( $request );
			if ( is_wp_error( $row ) ) {
				return $row;
			}
			$removed = null;
			if ( (int) $row->is_completed ) {
				$table   = self::table();
				$user_id = get_current_user_id();
				if ( $row->spawned_id ) {
					$gone = $wpdb->delete(
						$table,
						array(
							'id'           => (int) $row->spawned_id,
							'user_id'      => $user_id,
							'is_completed' => 0,
						),
						array( '%d', '%d', '%d' )
					);
					if ( $gone ) {
						$removed = (int) $row->spawned_id;
					}
				}
				$update = array(
					'is_completed' => 0,
					'completed_at' => null,
					'spawned_id'   => null,
					'updated_at'   => $this->now_mysql(),
				);
				$ok     = $wpdb->update(
					$table,
					$update,
					array(
						'id'      => (int) $row->id,
						'user_id' => $user_id,
					),
					self::formats( $update ),
					array( '%d', '%d' )
				);
				if ( false === $ok ) {
					return $this->db_error();
				}
			}
			return rest_ensure_response(
				array(
					'task'       => $this->format_task( $this->load_task( (int) $row->id ) ),
					'removed_id' => $removed,
				)
			);
		}

		/**
		 * POST /tasks/{id}/snooze
		 * Body: { preset: later_today|tomorrow|next_week|minutes, minutes?: int }
		 *  - later_today: +3h rounded up to :00/:30 (tomorrow 09:00 if past midnight)
		 *  - tomorrow / next_week: move the date, keep the time (if any)
		 *  - minutes: snooze only the reminder; the due date stays the same
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response|WP_Error
		 */
		public function rest_snooze_task( $request ) {
			global $wpdb;
			$row = $this->owned_task_or_error( $request );
			if ( is_wp_error( $row ) ) {
				return $row;
			}
			$in     = self::body( $request );
			$preset = isset( $in['preset'] ) ? sanitize_key( $in['preset'] ) : '';
			$now    = $this->now();
			$data   = array(
				'notification_sent_at' => null,
				'email_sent_at'        => null,
			);

			switch ( $preset ) {
				case 'later_today':
					$target = $now->modify( '+3 hours' );
					$mins   = (int) $target->format( 'i' );
					$target = $target->setTime( (int) $target->format( 'H' ), $mins > 30 ? 0 : 30 );
					if ( $mins > 30 ) {
						$target = $target->modify( '+1 hour' );
					}
					if ( $target->format( 'Y-m-d' ) !== $now->format( 'Y-m-d' ) ) {
						$target = $now->modify( '+1 day' )->setTime( 9, 0 );
					}
					$data['due_date']      = $target->format( 'Y-m-d' );
					$data['due_time']      = $target->format( 'H:i:00' );
					$data['snoozed_until'] = null;
					break;

				case 'tomorrow':
				case 'next_week':
					if ( 'tomorrow' === $preset ) {
						$target = $now->modify( '+1 day' );
					} else {
						$start  = (int) get_option( 'start_of_week', 1 );
						$diff   = ( $start - (int) $now->format( 'w' ) + 7 ) % 7;
						$target = $now->modify( '+' . ( 0 === $diff ? 7 : $diff ) . ' days' );
					}
					$data['due_date']      = $target->format( 'Y-m-d' );
					$data['due_time']      = $row->due_time ? $row->due_time : null;
					$data['snoozed_until'] = null;
					break;

				case 'minutes':
					$mins = isset( $in['minutes'] ) ? absint( $in['minutes'] ) : 10;
					$mins = max( 1, min( 1440, $mins ) );
					$data['snoozed_until'] = $now->modify( '+' . $mins . ' minutes' )->format( 'Y-m-d H:i:s' );
					break;

				default:
					return new WP_Error( 'devtasks_invalid_preset', __( 'Unknown snooze option.' ), array( 'status' => 400 ) );
			}

			$data['updated_at'] = $this->now_mysql();
			$ok                 = $wpdb->update(
				self::table(),
				$data,
				array(
					'id'      => (int) $row->id,
					'user_id' => get_current_user_id(),
				),
				self::formats( $data ),
				array( '%d', '%d' )
			);
			if ( false === $ok ) {
				return $this->db_error();
			}
			return rest_ensure_response( array( 'task' => $this->format_task( $this->load_task( (int) $row->id ) ) ) );
		}

		/**
		 * POST /tasks/{id}/notified — record that a browser reminder was shown,
		 * so it isn't repeated in other tabs/devices.
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response|WP_Error
		 */
		public function rest_mark_notified( $request ) {
			global $wpdb;
			$row = $this->owned_task_or_error( $request );
			if ( is_wp_error( $row ) ) {
				return $row;
			}
			$now = $this->now_mysql();
			$ok  = $wpdb->update(
				self::table(),
				array( 'notification_sent_at' => $now ),
				array(
					'id'      => (int) $row->id,
					'user_id' => get_current_user_id(),
				),
				array( '%s' ),
				array( '%d', '%d' )
			);
			if ( false === $ok ) {
				return $this->db_error();
			}
			return rest_ensure_response( array( 'task' => $this->format_task( $this->load_task( (int) $row->id ) ) ) );
		}

		/**
		 * POST /tasks/reorder  Body: { ids: [3, 1, 2] }
		 * The given IDs (e.g. a filtered list) take over the positions they
		 * already occupy in the user's full ordering, so hidden tasks keep
		 * their relative places.
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response|WP_Error
		 */
		public function rest_reorder_tasks( $request ) {
			global $wpdb;
			$in  = self::body( $request );
			$ids = isset( $in['ids'] ) && is_array( $in['ids'] ) ? array_values( array_unique( array_map( 'absint', $in['ids'] ) ) ) : array();
			$ids = array_values( array_filter( $ids ) );
			if ( empty( $ids ) || count( $ids ) > 5000 ) {
				return new WP_Error( 'devtasks_invalid_order', __( 'Provide a list of task IDs.' ), array( 'status' => 400 ) );
			}

			$table   = self::table();
			$user_id = get_current_user_id();
			// phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
			$rows = $wpdb->get_results( $wpdb->prepare( "SELECT id, sort_order FROM $table WHERE user_id = %d ORDER BY sort_order ASC, id DESC", $user_id ) );

			$all     = array_map( 'intval', wp_list_pluck( $rows, 'id' ) );
			$current = array();
			foreach ( $rows as $r ) {
				$current[ (int) $r->id ] = (int) $r->sort_order;
			}
			// Every submitted ID must belong to the current user.
			if ( count( array_diff( $ids, $all ) ) > 0 ) {
				return new WP_Error( 'devtasks_not_found', __( 'One or more tasks were not found.' ), array( 'status' => 404 ) );
			}

			// Replace the subset's slots with the new order.
			$subset = array_flip( $ids );
			$queue  = $ids;
			$final  = array();
			foreach ( $all as $id ) {
				$final[] = isset( $subset[ $id ] ) ? array_shift( $queue ) : $id;
			}

			// Renumber and update only rows whose position changed.
			$cases  = array();
			$params = array();
			$change = array();
			foreach ( $final as $pos => $id ) {
				if ( $current[ $id ] !== $pos ) {
					$cases[]  = 'WHEN %d THEN %d';
					$params[] = $id;
					$params[] = $pos;
					$change[] = $id;
				}
			}
			if ( ! empty( $change ) ) {
				foreach ( array_chunk( array_keys( $change ), 500 ) as $chunk ) {
					$case_sql = array();
					$args     = array();
					$in_ids   = array();
					foreach ( $chunk as $k ) {
						$case_sql[] = $cases[ $k ];
						$args[]     = $params[ $k * 2 ];
						$args[]     = $params[ $k * 2 + 1 ];
						$in_ids[]   = $change[ $k ];
					}
					$placeholders = implode( ',', array_fill( 0, count( $in_ids ), '%d' ) );
					$sql          = "UPDATE $table SET sort_order = CASE id " . implode( ' ', $case_sql ) . " END WHERE user_id = %d AND id IN ($placeholders)";
					// phpcs:ignore WordPress.DB.PreparedSQL.NotPrepared,WordPress.DB.PreparedSQLPlaceholders
					$ok = $wpdb->query( $wpdb->prepare( $sql, array_merge( $args, array( $user_id ), $in_ids ) ) );
					if ( false === $ok ) {
						return $this->db_error();
					}
				}
			}

			$order = array();
			foreach ( $final as $pos => $id ) {
				$order[ $id ] = $pos;
			}
			return rest_ensure_response(
				array(
					'updated' => count( $change ),
					'order'   => $order,
				)
			);
		}

		/**
		 * GET /categories
		 *
		 * @return WP_REST_Response
		 */
		public function rest_get_categories() {
			return rest_ensure_response( array( 'categories' => $this->get_user_categories( get_current_user_id() ) ) );
		}

		/**
		 * PUT /categories  Body: { categories: [{slug?, name, color}] }
		 * Tasks in removed categories become uncategorised.
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response|WP_Error
		 */
		public function rest_update_categories( $request ) {
			global $wpdb;
			$in  = self::body( $request );
			$raw = isset( $in['categories'] ) && is_array( $in['categories'] ) ? $in['categories'] : null;
			if ( null === $raw ) {
				return new WP_Error( 'devtasks_invalid_categories', __( 'Provide a list of categories.' ), array( 'status' => 400 ) );
			}
			if ( count( $raw ) > self::MAX_CATEGORIES ) {
				return new WP_Error( 'devtasks_too_many_categories', __( 'Too many categories.' ), array( 'status' => 400 ) );
			}

			$clean = array();
			$seen  = array();
			foreach ( $raw as $cat ) {
				if ( ! is_array( $cat ) ) {
					continue;
				}
				$name = self::clean_line( isset( $cat['name'] ) ? $cat['name'] : '', 40 );
				if ( '' === $name ) {
					continue;
				}
				$slug = sanitize_key( isset( $cat['slug'] ) && '' !== $cat['slug'] ? $cat['slug'] : sanitize_title( $name ) );
				$slug = substr( '' === $slug ? 'cat-' . wp_generate_password( 6, false, false ) : $slug, 0, 40 );
				$base = $slug;
				$n    = 2;
				while ( isset( $seen[ $slug ] ) ) {
					$slug = substr( $base, 0, 36 ) . '-' . $n++;
				}
				$color = isset( $cat['color'] ) ? sanitize_hex_color( $cat['color'] ) : '';
				$clean[] = array(
					'slug'  => strtolower( $slug ),
					'name'  => $name,
					'color' => $color ? $color : '#8b95a7',
				);
				$seen[ $slug ] = true;
			}

			$user_id = get_current_user_id();
			$removed = array_diff( $this->category_slugs( $user_id ), wp_list_pluck( $clean, 'slug' ) );
			update_user_meta( $user_id, self::META_CATS, $clean );

			if ( ! empty( $removed ) ) {
				$table        = self::table();
				$removed      = array_values( $removed );
				$placeholders = implode( ',', array_fill( 0, count( $removed ), '%s' ) );
				// phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared,WordPress.DB.PreparedSQLPlaceholders
				$wpdb->query( $wpdb->prepare( "UPDATE $table SET category = '' WHERE user_id = %d AND category IN ($placeholders)", array_merge( array( $user_id ), $removed ) ) );
			}

			return rest_ensure_response(
				array(
					'categories' => $this->get_user_categories( $user_id ),
					'removed'    => array_values( $removed ),
				)
			);
		}

		/**
		 * GET /settings
		 *
		 * @return WP_REST_Response
		 */
		public function rest_get_settings() {
			return rest_ensure_response( array( 'settings' => $this->settings_payload( get_current_user_id() ) ) );
		}

		/**
		 * @param int $user_id User.
		 * @return array
		 */
		private function settings_payload( $user_id ) {
			$user = get_userdata( $user_id );
			return array_merge(
				$this->get_user_settings( $user_id ),
				array(
					'email'            => $user ? $user->user_email : '',
					'wp_cron_disabled' => defined( 'DISABLE_WP_CRON' ) && DISABLE_WP_CRON,
					'lead_options'     => self::$lead_options,
				)
			);
		}

		/**
		 * PUT /settings  Body: { email_reminders: bool, email_lead_minutes: int }
		 *
		 * @param WP_REST_Request $request Request.
		 * @return WP_REST_Response|WP_Error
		 */
		public function rest_update_settings( $request ) {
			$in       = self::body( $request );
			$user_id  = get_current_user_id();
			$settings = $this->get_user_settings( $user_id );

			if ( array_key_exists( 'email_reminders', $in ) ) {
				$settings['email_reminders'] = rest_sanitize_boolean( $in['email_reminders'] );
			}
			if ( array_key_exists( 'email_lead_minutes', $in ) ) {
				$lead = (int) $in['email_lead_minutes'];
				if ( ! in_array( $lead, self::$lead_options, true ) ) {
					return new WP_Error( 'devtasks_invalid_lead', __( 'Invalid reminder lead time.' ), array( 'status' => 400 ) );
				}
				$settings['email_lead_minutes'] = $lead;
			}

			update_user_meta( $user_id, self::META_SETTINGS, $settings );
			if ( $settings['email_reminders'] ) {
				update_user_meta( $user_id, self::META_EMAIL_ON, '1' );
				if ( ! wp_next_scheduled( self::CRON_HOOK ) ) {
					wp_schedule_event( time() + 60, self::CRON_SCHEDULE, self::CRON_HOOK );
				}
			} else {
				delete_user_meta( $user_id, self::META_EMAIL_ON );
			}
			return rest_ensure_response( array( 'settings' => $this->settings_payload( $user_id ) ) );
		}

		/* =====================================================================
		 * WP-Cron e-mail reminders (opt-in per user)
		 * ================================================================== */

		/**
		 * @param array $schedules Existing schedules.
		 * @return array
		 */
		public function cron_schedules( $schedules ) {
			$schedules[ self::CRON_SCHEDULE ] = array(
				'interval' => 5 * MINUTE_IN_SECONDS,
				'display'  => 'Every 5 minutes (DevTasks)',
			);
			return $schedules;
		}

		/**
		 * Send one digest e-mail per user listing timed tasks whose reminder
		 * time has arrived (due time minus lead, or the snooze time).
		 * WP-Cron only fires on site traffic unless a real cron job calls
		 * wp-cron.php — see installation-guide.md.
		 */
		public function run_email_reminders() {
			global $wpdb;
			$user_ids = get_users(
				array(
					'meta_key'   => self::META_EMAIL_ON, // phpcs:ignore WordPress.DB.SlowDBQuery
					'meta_value' => '1', // phpcs:ignore WordPress.DB.SlowDBQuery
					'fields'     => 'ID',
					'number'     => 200,
				)
			);
			if ( empty( $user_ids ) ) {
				wp_clear_scheduled_hook( self::CRON_HOOK );
				return;
			}

			$table   = self::table();
			$now     = $this->now();
			$now_sql = $now->format( 'Y-m-d H:i:s' );
			$stale   = $now->modify( '-12 hours' )->format( 'Y-m-d H:i:s' );

			foreach ( $user_ids as $user_id ) {
				$user_id = (int) $user_id;
				if ( ! user_can( $user_id, $this->capability() ) ) {
					continue;
				}
				$settings = $this->get_user_settings( $user_id );
				$horizon  = $now->modify( '+' . (int) $settings['email_lead_minutes'] . ' minutes' )->format( 'Y-m-d H:i:s' );

				// phpcs:disable WordPress.DB.PreparedSQL.InterpolatedNotPrepared
				$rows = $wpdb->get_results(
					$wpdb->prepare(
						"SELECT * FROM $table
						 WHERE user_id = %d AND is_completed = 0 AND email_sent_at IS NULL AND due_date IS NOT NULL
						   AND (
						     ( snoozed_until IS NOT NULL AND snoozed_until <= %s )
						     OR ( snoozed_until IS NULL AND due_time IS NOT NULL
						          AND TIMESTAMP(due_date, due_time) <= %s
						          AND TIMESTAMP(due_date, due_time) >= %s )
						   )
						 ORDER BY due_date ASC, due_time ASC LIMIT 50",
						$user_id,
						$now_sql,
						$horizon,
						$stale
					)
				);
				// phpcs:enable
				if ( empty( $rows ) ) {
					continue;
				}

				$user = get_userdata( $user_id );
				if ( ! $user || ! is_email( $user->user_email ) ) {
					continue;
				}

				$lines = array();
				foreach ( $rows as $row ) {
					$when    = $row->due_time
						? wp_date( get_option( 'time_format' ), strtotime( $row->due_date . ' ' . $row->due_time . ' ' . wp_timezone_string() ) )
						: '';
					// Plain-text e-mail: titles are sent verbatim (no HTML context).
					$lines[] = '• ' . $row->title . ( $when ? ' — ' . $when : '' );
				}
				$subject = sprintf(
					/* translators: %d number of tasks */
					_n( '[DevTasks] %d task needs your attention', '[DevTasks] %d tasks need your attention', count( $rows ) ),
					count( $rows )
				);
				$body = "Reminder from DevTasks:\n\n" . implode( "\n", $lines ) . "\n\nOpen your dashboard: " . self::app_url() . "\n";
				$body = (string) apply_filters( 'devtasks_reminder_email_body', $body, $rows, $user );

				if ( wp_mail( $user->user_email, $subject, $body ) ) {
					$ids          = array_map( 'intval', wp_list_pluck( $rows, 'id' ) );
					$placeholders = implode( ',', array_fill( 0, count( $ids ), '%d' ) );
					// phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared,WordPress.DB.PreparedSQLPlaceholders
					$wpdb->query( $wpdb->prepare( "UPDATE $table SET email_sent_at = %s WHERE user_id = %d AND id IN ($placeholders)", array_merge( array( $now_sql, $user_id ), $ids ) ) );
				}
			}
		}

		/* =====================================================================
		 * Headless integration: CORS + account/health endpoints
		 * ================================================================== */

		/**
		 * Frontend origins allowed to call the API (DEVTASKS_ALLOWED_ORIGINS,
		 * filterable). An empty list allows any origin; that's safe because
		 * every request must carry the user's Application Password, which
		 * another site can't know, but setting your Render URL is recommended.
		 *
		 * @return string[]
		 */
		public static function allowed_origins() {
			$raw  = defined( 'DEVTASKS_ALLOWED_ORIGINS' ) ? (string) DEVTASKS_ALLOWED_ORIGINS : '';
			$list = array();
			foreach ( explode( ',', $raw ) as $origin ) {
				$origin = untrailingslashit( strtolower( trim( $origin ) ) );
				if ( '' !== $origin ) {
					$list[] = $origin;
				}
			}
			return array_values( (array) apply_filters( 'devtasks_allowed_origins', $list ) );
		}

		/**
		 * @param string $origin Origin header value.
		 * @return bool
		 */
		private static function origin_allowed( $origin ) {
			$origin  = untrailingslashit( strtolower( (string) $origin ) );
			$allowed = self::allowed_origins();
			if ( empty( $allowed ) ) {
				return true;
			}
			$home = wp_parse_url( home_url() );
			$self = isset( $home['scheme'], $home['host'] ) ? strtolower( $home['scheme'] . '://' . $home['host'] . ( isset( $home['port'] ) ? ':' . $home['port'] : '' ) ) : '';
			return $origin === $self || in_array( $origin, $allowed, true );
		}

		/** @return string Frontend URL used for links in reminder e-mails. */
		private static function app_url() {
			if ( defined( 'DEVTASKS_APP_URL' ) && DEVTASKS_APP_URL ) {
				return (string) DEVTASKS_APP_URL;
			}
			$allowed = self::allowed_origins();
			return $allowed ? $allowed[0] . '/' : home_url( '/' );
		}

		/**
		 * Let browsers send the method-override header cross-origin
		 * (fallback for hosts that block PUT/DELETE).
		 *
		 * @param string[] $headers Allowed headers.
		 * @return string[]
		 */
		public function cors_allowed_headers( $headers ) {
			$headers[] = 'X-HTTP-Method-Override';
			return array_values( array_unique( $headers ) );
		}

		/**
		 * Runs after WordPress core's own CORS headers (priority 10). For
		 * DevTasks routes: echo the origin only if it's allowed, and never
		 * allow cross-origin cookies; auth is the Authorization header.
		 *
		 * @param bool             $served  Whether the request was served.
		 * @param mixed            $result  Result.
		 * @param WP_REST_Request  $request Request.
		 * @return bool
		 */
		public function cors_headers( $served, $result, $request ) {
			if ( ! ( $request instanceof WP_REST_Request ) || 0 !== strpos( $request->get_route(), '/' . self::REST_NS ) ) {
				return $served;
			}
			$origin = get_http_origin();
			if ( ! $origin || headers_sent() ) {
				return $served;
			}
			header_remove( 'Access-Control-Allow-Credentials' );
			if ( self::origin_allowed( $origin ) ) {
				header( 'Access-Control-Allow-Origin: ' . esc_url_raw( $origin ) );
				header( 'Access-Control-Max-Age: 600' );
			} else {
				header_remove( 'Access-Control-Allow-Origin' );
			}
			return $served;
		}

		/**
		 * GET /me: who am I + site settings the frontend needs
		 * (timezone, week start, time format).
		 *
		 * @return WP_REST_Response
		 */
		public function rest_me() {
			$user  = wp_get_current_user();
			$first = (string) get_user_meta( $user->ID, 'first_name', true );
			return rest_ensure_response(
				array(
					'version' => self::VERSION,
					'user'    => array(
						'name'         => '' !== $first ? $first : $user->display_name,
						'display_name' => $user->display_name,
						'login'        => $user->user_login,
					),
					'site'    => array(
						'name'        => get_bloginfo( 'name' ),
						'url'         => home_url( '/' ),
						'timezone'    => wp_timezone_string(),
						'gmtOffset'   => (float) get_option( 'gmt_offset', 0 ) * 60,
						'startOfWeek' => (int) get_option( 'start_of_week', 1 ),
						'timeFormat'  => (string) get_option( 'time_format', 'g:i a' ),
						'now'         => $this->now()->format( 'Y-m-d\TH:i:s' ),
					),
				)
			);
		}

		/**
		 * GET /ping: public health check used by the sign-in screen to explain
		 * failures. Reveals no user data.
		 *
		 * @return WP_REST_Response
		 */
		public function rest_ping() {
			$auth_header = ! empty( $_SERVER['HTTP_AUTHORIZATION'] ) || ! empty( $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ) || ! empty( $_SERVER['PHP_AUTH_USER'] );
			$origin      = get_http_origin();
			return rest_ensure_response(
				array(
					'ok'                    => true,
					'version'               => self::VERSION,
					'https'                 => is_ssl(),
					'app_passwords'         => function_exists( 'wp_is_application_passwords_available' ) && wp_is_application_passwords_available(),
					'authorization_header'  => $auth_header,
					'origin_allowed'        => $origin ? self::origin_allowed( $origin ) : true,
				)
			);
		}
	}

	DevTasks_App::instance();

endif;
