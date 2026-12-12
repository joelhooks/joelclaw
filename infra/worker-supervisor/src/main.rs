use std::collections::HashMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::thread;
use std::time::{Duration, Instant};

type DynError = Box<dyn std::error::Error + Send + Sync>;

type CInt = i32;

const SIGTERM: CInt = 15;
const SIGINT: CInt = 2;
const SIGHUP: CInt = 1;
const SIGKILL: CInt = 9;

const DEFAULT_CONFIG_PATH: &str = "~/.config/worker-supervisor.toml";
const DEFAULT_PATH: &str = "~/.bun/bin:~/.local/bin:~/.local/share/fnm/aliases/default/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
const SECRET_MAPPINGS: [(&str, &str); 8] = [
    ("claude_oauth_token", "CLAUDE_CODE_OAUTH_TOKEN"),
    ("todoist_client_secret", "TODOIST_CLIENT_SECRET"),
    ("todoist_api_token", "TODOIST_API_TOKEN"),
    ("front_rules_webhook_secret", "FRONT_RULES_WEBHOOK_SECRET"),
    ("joelclaw-front-app-secret", "FRONT_APPLICATION_SECRET"),
    ("front_api_token", "FRONT_API_TOKEN"),
    ("vercel_webhook_secret", "VERCEL_WEBHOOK_SECRET"),
    ("inngest_proxy_sysbus_worker", "INNGEST_PROXY_TOKEN"),
];

static RECEIVED_SIGNAL: AtomicI32 = AtomicI32::new(0);

unsafe extern "C" {
    fn signal(sig: CInt, handler: usize) -> usize;
    fn kill(pid: CInt, sig: CInt) -> CInt;
}

#[derive(Debug, Clone)]
struct Cli {
    config_path: PathBuf,
    dry_run: bool,
}

#[derive(Debug, Clone)]
struct Config {
    worker_dir: String,
    command: Vec<String>,
    port: u16,
    health_endpoint: String,
    sync_endpoint: String,
    log_stdout: String,
    log_stderr: String,
    env_file: String,
    drain_timeout_secs: u64,
    health_interval_secs: u64,
    health_failures_before_restart: u32,
    restart_backoff_max_secs: u64,
    startup_sync_delay_secs: u64,
    http_timeout_secs: u64,
    /// Extra `secret_name=ENV_VAR` leases from the config file, merged over
    /// SECRET_MAPPINGS so a token change needs a config edit, not a rebuild.
    extra_secret_mappings: Vec<(String, String)>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            worker_dir: "~/Code/joelhooks/joelclaw/packages/system-bus".to_string(),
            command: vec![
                "bun".to_string(),
                "run".to_string(),
                "src/serve.ts".to_string(),
            ],
            port: 3111,
            health_endpoint: "/".to_string(),
            sync_endpoint: "/api/inngest".to_string(),
            log_stdout: "~/.local/log/system-bus-worker.log".to_string(),
            log_stderr: "~/.local/log/system-bus-worker.err".to_string(),
            env_file: "~/.config/system-bus.env".to_string(),
            drain_timeout_secs: 5,
            health_interval_secs: 30,
            health_failures_before_restart: 3,
            restart_backoff_max_secs: 30,
            startup_sync_delay_secs: 5,
            http_timeout_secs: 5,
            extra_secret_mappings: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionOutcome {
    Restart,
    Shutdown,
}

extern "C" fn signal_handler(signal: CInt) {
    RECEIVED_SIGNAL.store(signal, Ordering::SeqCst);
}

fn main() -> Result<(), DynError> {
    let cli = parse_args()?;
    let config = load_config(&cli.config_path)?;
    install_signal_handlers();

    if cli.dry_run {
        eprintln!(
            "[worker-supervisor] dry run config path: {}",
            cli.config_path.display()
        );
        eprintln!("[worker-supervisor] effective config: {config:#?}");
        return Ok(());
    }

    run_supervisor(config)
}

fn parse_args() -> Result<Cli, DynError> {
    let mut args = env::args().skip(1);
    let mut config_path = expand_home(DEFAULT_CONFIG_PATH);
    let mut dry_run = false;

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--config" => {
                let value = args.next().ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidInput, "--config requires a path")
                })?;
                config_path = expand_home(&value);
            }
            "--dry-run" => {
                dry_run = true;
            }
            "--help" | "-h" => {
                println!("worker-supervisor [--config PATH] [--dry-run]");
                std::process::exit(0);
            }
            unknown => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("unknown argument: {unknown}"),
                )
                .into());
            }
        }
    }

    Ok(Cli {
        config_path,
        dry_run,
    })
}

fn load_config(path: &Path) -> Result<Config, DynError> {
    let mut config = Config::default();

    if !path.exists() {
        return Ok(config);
    }

    let raw = fs::read_to_string(path)?;
    apply_toml_overrides(&mut config, &raw)?;
    Ok(config)
}

fn apply_toml_overrides(config: &mut Config, raw: &str) -> Result<(), DynError> {
    for (line_number, original_line) in raw.lines().enumerate() {
        let line = strip_comment(original_line).trim();
        if line.is_empty() || line.starts_with('[') {
            continue;
        }

        let Some((key, value)) = line.split_once('=') else {
            continue;
        };

        let key = key.trim();
        let value = value.trim();

        match key {
            "worker_dir" => config.worker_dir = parse_toml_string(value)?,
            "command" => config.command = parse_toml_string_array(value)?,
            "port" => config.port = parse_toml_int(value, line_number + 1)? as u16,
            "health_endpoint" => config.health_endpoint = parse_toml_string(value)?,
            "sync_endpoint" => config.sync_endpoint = parse_toml_string(value)?,
            "log_stdout" => config.log_stdout = parse_toml_string(value)?,
            "log_stderr" => config.log_stderr = parse_toml_string(value)?,
            "env_file" => config.env_file = parse_toml_string(value)?,
            "drain_timeout_secs" => {
                config.drain_timeout_secs = parse_toml_int(value, line_number + 1)?
            }
            "health_interval_secs" => {
                config.health_interval_secs = parse_toml_int(value, line_number + 1)?
            }
            "health_failures_before_restart" => {
                config.health_failures_before_restart =
                    parse_toml_int(value, line_number + 1)? as u32
            }
            "restart_backoff_max_secs" => {
                config.restart_backoff_max_secs = parse_toml_int(value, line_number + 1)?
            }
            "startup_sync_delay_secs" => {
                config.startup_sync_delay_secs = parse_toml_int(value, line_number + 1)?
            }
            "http_timeout_secs" => {
                config.http_timeout_secs = parse_toml_int(value, line_number + 1)?
            }
            "secret_mappings" => {
                // Liveness first: a bad entry must not crash-loop the worker's
                // supervisor. All-or-nothing, so a partially valid list never
                // half-applies: one invalid entry drops every extra, with a
                // warning, and only the built-in leases run.
                let parsed = parse_toml_string_array(value)
                    .and_then(|entries| parse_secret_mappings(&entries, line_number + 1));
                match parsed {
                    Ok(mappings) => config.extra_secret_mappings = mappings,
                    Err(error) => {
                        eprintln!(
                            "[worker-supervisor] WARNING: ignoring secret_mappings ({error}); using built-in leases only"
                        );
                        config.extra_secret_mappings = Vec::new();
                    }
                }
            }
            _ => {}
        }
    }

    if config.command.is_empty() {
        return Err(
            io::Error::new(io::ErrorKind::InvalidInput, "command must not be empty").into(),
        );
    }

    Ok(())
}

fn strip_comment(line: &str) -> &str {
    let mut in_quote = false;
    let mut quote_char = '\0';

    for (idx, ch) in line.char_indices() {
        if in_quote {
            if ch == quote_char {
                in_quote = false;
            }
            continue;
        }

        if ch == '\'' || ch == '"' {
            in_quote = true;
            quote_char = ch;
            continue;
        }

        if ch == '#' {
            return &line[..idx];
        }
    }

    line
}

fn parse_toml_string(value: &str) -> Result<String, DynError> {
    let value = value.trim();
    if value.len() >= 2 {
        if (value.starts_with('"') && value.ends_with('"'))
            || (value.starts_with('\'') && value.ends_with('\''))
        {
            return Ok(unescape_string(&value[1..value.len() - 1]));
        }
    }

    Ok(value.to_string())
}

fn parse_toml_string_array(value: &str) -> Result<Vec<String>, DynError> {
    let value = value.trim();
    if !(value.starts_with('[') && value.ends_with(']')) {
        return Err(
            io::Error::new(io::ErrorKind::InvalidInput, "array must use [..] syntax").into(),
        );
    }

    let mut out = Vec::new();
    let mut current = String::new();
    let mut in_quote = false;
    let mut quote_char = '\0';
    let mut escaped = false;

    for ch in value[1..value.len() - 1].chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }

        if ch == '\\' && in_quote {
            escaped = true;
            current.push(ch);
            continue;
        }

        if in_quote {
            current.push(ch);
            if ch == quote_char {
                in_quote = false;
            }
            continue;
        }

        if ch == '\'' || ch == '"' {
            in_quote = true;
            quote_char = ch;
            current.push(ch);
            continue;
        }

        if ch == ',' {
            let item = current.trim();
            if !item.is_empty() {
                out.push(parse_toml_string(item)?);
            }
            current.clear();
            continue;
        }

        current.push(ch);
    }

    let trailing = current.trim();
    if !trailing.is_empty() {
        out.push(parse_toml_string(trailing)?);
    }

    Ok(out)
}

fn parse_toml_int(value: &str, line: usize) -> Result<u64, DynError> {
    value.trim().parse::<u64>().map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid integer at line {line}: {value}"),
        )
        .into()
    })
}

fn unescape_string(value: &str) -> String {
    let mut out = String::new();
    let mut chars = value.chars();

    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }

        match chars.next() {
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => out.push('\r'),
            Some('"') => out.push('"'),
            Some('\\') => out.push('\\'),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }

    out
}

fn run_supervisor(config: Config) -> Result<(), DynError> {
    let mut backoff_secs = 1_u64;

    loop {
        kill_processes_on_port(&config)?;
        let env_overrides = load_child_env(&config)?;

        if let Err(error) = run_host_import_preflight(&config, &env_overrides) {
            let error_text = error.to_string();
            eprintln!("[worker-supervisor] ERROR: {error_text}");
            emit_supervisor_otel(
                "worker.supervisor.preflight.failed",
                false,
                "error",
                Some(&error_text),
            );
            eprintln!(
                "[worker-supervisor] preflight failed; retrying in {}s",
                backoff_secs
            );
            thread::sleep(Duration::from_secs(backoff_secs));
            backoff_secs = (backoff_secs.saturating_mul(2)).min(config.restart_backoff_max_secs);
            continue;
        }

        let mut child = spawn_worker(&config, &env_overrides)?;

        let outcome = monitor_child(&config, &mut child, &mut backoff_secs, &env_overrides)?;
        if outcome == SessionOutcome::Shutdown {
            return Ok(());
        }

        eprintln!(
            "[worker-supervisor] worker exited; restarting in {}s",
            backoff_secs
        );
        thread::sleep(Duration::from_secs(backoff_secs));
        backoff_secs = (backoff_secs.saturating_mul(2)).min(config.restart_backoff_max_secs);
    }
}

fn sync_function_registry(
    env_overrides: &HashMap<String, String>,
    inherited_drain: Option<&str>,
    sync: impl FnOnce() -> bool,
) {
    // Command inherits the supervisor environment unless the env file overrides it.
    let drain_enabled = env_overrides
        .get("INNGEST_DRAIN_ENABLED")
        .map(String::as_str)
        .or(inherited_drain)
        == Some("1");
    if drain_enabled {
        eprintln!("[worker-supervisor] function registry sync skipped for drain");
    } else if sync() {
        eprintln!("[worker-supervisor] function registry sync succeeded");
    } else {
        eprintln!("[worker-supervisor] WARNING: function registry sync failed");
    }
}

fn monitor_child(
    config: &Config,
    child: &mut Child,
    backoff_secs: &mut u64,
    env_overrides: &HashMap<String, String>,
) -> Result<SessionOutcome, DynError> {
    let start = Instant::now();
    let mut synced = false;
    let mut last_health_check = Instant::now();
    let mut consecutive_health_failures = 0_u32;

    loop {
        if let Some(signal) = take_signal() {
            eprintln!("[worker-supervisor] forwarding signal {} to worker", signal);
            shutdown_child(child, signal, config.drain_timeout_secs)?;
            return Ok(SessionOutcome::Shutdown);
        }

        if let Some(exit_status) = child.try_wait()? {
            log_exit_status(exit_status);
            return Ok(SessionOutcome::Restart);
        }

        if !synced && start.elapsed() >= Duration::from_secs(config.startup_sync_delay_secs) {
            sync_function_registry(
                env_overrides,
                env::var("INNGEST_DRAIN_ENABLED").ok().as_deref(),
                || {
                    http_request_ok(
                        "PUT",
                        config.port,
                        &config.sync_endpoint,
                        Duration::from_secs(config.http_timeout_secs),
                    )
                },
            );
            synced = true;
            last_health_check = Instant::now();
        }

        if synced && last_health_check.elapsed() >= Duration::from_secs(config.health_interval_secs)
        {
            if http_request_ok(
                "GET",
                config.port,
                &config.health_endpoint,
                Duration::from_secs(config.http_timeout_secs),
            ) {
                consecutive_health_failures = 0;
                *backoff_secs = 1;
                eprintln!("[worker-supervisor] health check OK");
            } else {
                consecutive_health_failures += 1;
                eprintln!(
                    "[worker-supervisor] health check failed ({}/{})",
                    consecutive_health_failures, config.health_failures_before_restart
                );
            }

            if consecutive_health_failures >= config.health_failures_before_restart {
                eprintln!("[worker-supervisor] restarting worker after health check failures");
                emit_supervisor_otel(
                    "worker.supervisor.health_check.restart",
                    false,
                    "warn",
                    Some("restarting worker after repeated health-check failures"),
                );
                shutdown_child(child, SIGTERM, config.drain_timeout_secs)?;
                return Ok(SessionOutcome::Restart);
            }

            last_health_check = Instant::now();
        }

        thread::sleep(Duration::from_millis(250));
    }
}

fn spawn_worker(
    config: &Config,
    env_overrides: &HashMap<String, String>,
) -> Result<Child, DynError> {
    let stdout_path = expand_home(&config.log_stdout);
    let stderr_path = expand_home(&config.log_stderr);
    ensure_parent_dir(&stdout_path)?;
    ensure_parent_dir(&stderr_path)?;

    let stdout_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(stdout_path)?;
    let stderr_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(stderr_path)?;

    let worker_dir = expand_home(&config.worker_dir);
    let (program, args) = config
        .command
        .split_first()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "command must not be empty"))?;

    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(worker_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file))
        .envs(env_overrides);

    let child = command.spawn()?;
    eprintln!("[worker-supervisor] started worker pid={}", child.id());
    Ok(child)
}

fn run_host_import_preflight(
    config: &Config,
    env_overrides: &HashMap<String, String>,
) -> Result<(), DynError> {
    let worker_dir = expand_home(&config.worker_dir);
    let (program, _) = config
        .command
        .split_first()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "command must not be empty"))?;

    let program_name = Path::new(program)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(program);

    if !program_name.contains("bun") {
        return Ok(());
    }

    let output = Command::new(program)
        .arg("--eval")
        .arg("await import('./src/inngest/functions/index.host.ts');")
        .current_dir(worker_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .envs(env_overrides)
        .output()?;

    if output.status.success() {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        "unknown preflight error".to_string()
    };

    let clipped = clip_for_log(&detail, 1_200);
    Err(io::Error::new(
        io::ErrorKind::Other,
        format!("host import preflight failed: {clipped}"),
    )
    .into())
}

fn emit_supervisor_otel(action: &str, success: bool, level: &str, error: Option<&str>) {
    let mut command = Command::new("joelclaw");
    command
        .arg("otel")
        .arg("emit")
        .arg(action)
        .arg("--source")
        .arg("worker-supervisor")
        .arg("--component")
        .arg("host-worker")
        .arg("--level")
        .arg(level)
        .arg("--success")
        .arg(if success { "true" } else { "false" })
        .env("PATH", expand_path_list(DEFAULT_PATH));

    if let Some(message) = error {
        command.arg("--error").arg(message);
    }

    match command.output() {
        Ok(output) if !output.status.success() => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            eprintln!(
                "[worker-supervisor] WARNING: failed to emit OTEL event {}: {}",
                action,
                clip_for_log(stderr.trim(), 400)
            );
        }
        Err(error) => {
            eprintln!(
                "[worker-supervisor] WARNING: unable to run joelclaw otel emit for {}: {}",
                action, error
            );
        }
        _ => {}
    }
}

fn clip_for_log(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }

    text.chars().take(max_chars).collect::<String>() + "…"
}

fn ensure_parent_dir(path: &Path) -> Result<(), DynError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    Ok(())
}

fn load_child_env(config: &Config) -> Result<HashMap<String, String>, DynError> {
    let mut env_overrides = HashMap::new();
    env_overrides.insert("PATH".to_string(), expand_path_list(DEFAULT_PATH));
    env_overrides.insert("WORKER_ROLE".to_string(), "host".to_string());

    let env_file = expand_home(&config.env_file);
    let file_env = parse_env_file(&env_file)?;
    env_overrides.extend(file_env);

    for (secret_name, env_var) in effective_secret_mappings(config) {
        match lease_secret(&secret_name)? {
            Some(value) => {
                env_overrides.insert(env_var.to_string(), value);
            }
            None => {
                eprintln!(
                    "[worker-supervisor] WARNING: failed to lease secret {}",
                    secret_name
                );
            }
        }
    }

    Ok(env_overrides)
}

fn is_env_var_name(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(c) if c.is_ascii_uppercase() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

fn is_secret_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'))
}

fn parse_secret_mappings(
    entries: &[String],
    line_number: usize,
) -> Result<Vec<(String, String)>, DynError> {
    let mut out = Vec::new();
    for entry in entries {
        let Some((secret, env_var)) = entry.split_once('=') else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("line {line_number}: secret_mappings entry must be secret_name=ENV_VAR"),
            )
            .into());
        };
        let (secret, env_var) = (secret.trim(), env_var.trim());
        if !is_secret_name(secret) || !is_env_var_name(env_var) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("line {line_number}: invalid secret_mappings entry for {env_var:?}"),
            )
            .into());
        }
        out.push((secret.to_string(), env_var.to_string()));
    }
    Ok(out)
}

/// Built-in mappings first, then config extras. An extra that targets an env var
/// already mapped replaces that mapping, so one env var never has two sources.
fn effective_secret_mappings(config: &Config) -> Vec<(String, String)> {
    let mut mappings: Vec<(String, String)> = SECRET_MAPPINGS
        .iter()
        .map(|(secret, env_var)| (secret.to_string(), env_var.to_string()))
        .collect();
    for (secret, env_var) in &config.extra_secret_mappings {
        mappings.retain(|(_, existing)| existing != env_var);
        mappings.push((secret.clone(), env_var.clone()));
    }
    mappings
}

fn parse_env_file(path: &Path) -> Result<HashMap<String, String>, DynError> {
    if !path.exists() {
        return Ok(HashMap::new());
    }

    let file = fs::File::open(path)?;
    let reader = BufReader::new(file);
    let mut vars = HashMap::new();

    for line_result in reader.lines() {
        let line = line_result?;
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }

        let normalized = trimmed.strip_prefix("export ").unwrap_or(trimmed);
        let Some((key, value)) = normalized.split_once('=') else {
            continue;
        };

        let value = strip_wrapping_quotes(value.trim()).to_string();
        vars.insert(key.trim().to_string(), value);
    }

    Ok(vars)
}

fn strip_wrapping_quotes(value: &str) -> &str {
    if value.len() >= 2 {
        if (value.starts_with('"') && value.ends_with('"'))
            || (value.starts_with('\'') && value.ends_with('\''))
        {
            return &value[1..value.len() - 1];
        }
    }
    value
}

fn lease_secret(secret_name: &str) -> Result<Option<String>, DynError> {
    let mut command = Command::new("secrets");
    command
        .arg("lease")
        .arg(secret_name)
        .arg("--ttl")
        .arg("24h")
        .env("PATH", expand_path_list(DEFAULT_PATH));

    let output = match command.output() {
        Ok(output) => output,
        Err(error) => {
            eprintln!("[worker-supervisor] WARNING: failed to run secrets CLI: {error}");
            return Ok(None);
        }
    };

    if !output.status.success() {
        return Ok(None);
    }

    let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if value.is_empty() {
        return Ok(None);
    }

    Ok(Some(value))
}

// lsof exit 1 means no listener. Any other failure is not evidence that the port is free.
fn listener_pids(port: u16) -> Result<Vec<CInt>, DynError> {
    let output = Command::new("/usr/sbin/lsof")
        .args(["-nP", "-ti", &format!("tcp:{port}"), "-sTCP:LISTEN"])
        .output()?;
    if !output.status.success() && output.status.code() != Some(1) {
        return Err(io::Error::other(format!("lsof failed: {}", output.status)).into());
    }
    Ok(parse_listener_pids(&String::from_utf8_lossy(
        &output.stdout,
    )))
}

fn parse_listener_pids(output: &str) -> Vec<CInt> {
    output
        .lines()
        .filter_map(|line| line.trim().parse::<CInt>().ok())
        .filter(|pid| *pid > 0)
        .collect()
}

fn pid_command(pid: CInt) -> Result<Option<String>, DynError> {
    let output = Command::new("/bin/ps")
        .args(["-o", "command=", "-p", &pid.to_string()])
        .output()?;
    if !output.status.success() {
        return Ok(None); // The process may have exited between lsof and ps.
    }
    Ok(Some(
        String::from_utf8_lossy(&output.stdout).trim().to_string(),
    ))
}

fn is_worker_command(command_line: &str, configured: &[String]) -> bool {
    let actual: Vec<&str> = command_line.split_whitespace().collect();
    actual.len() == configured.len()
        && !actual.is_empty()
        && Path::new(actual[0]).file_name() == Path::new(&configured[0]).file_name()
        && actual[1..]
            .iter()
            .zip(&configured[1..])
            .all(|(a, b)| *a == b)
}

fn kill_processes_on_port(config: &Config) -> Result<(), DynError> {
    for pid in listener_pids(config.port)? {
        let command = pid_command(pid)?.unwrap_or_default();
        if !is_worker_command(&command, &config.command) {
            eprintln!(
                "[worker-supervisor] refusing to kill pid={} (not the worker): {}",
                pid, command
            );
            continue;
        }
        // Recheck both the socket and identity before signalling a potentially reused PID.
        if !listener_pids(config.port)?.contains(&pid)
            || !pid_command(pid)?.is_some_and(|cmd| is_worker_command(&cmd, &config.command))
        {
            continue;
        }
        eprintln!(
            "[worker-supervisor] terminating stale worker pid={} on port {}",
            pid, config.port
        );
        unsafe {
            let _ = kill(pid, SIGTERM);
        }

        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if !listener_pids(config.port)?.contains(&pid) {
                break;
            }
            thread::sleep(Duration::from_millis(100));
        }
        if listener_pids(config.port)?.contains(&pid) {
            let command = pid_command(pid)?.unwrap_or_default();
            if is_worker_command(&command, &config.command) {
                eprintln!(
                    "[worker-supervisor] killing unresponsive worker pid={} on port {}",
                    pid, config.port
                );
                unsafe {
                    let _ = kill(pid, SIGKILL);
                }
            } else {
                eprintln!(
                    "[worker-supervisor] refusing to kill pid={} (not the worker): {}",
                    pid, command
                );
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drain_skips_startup_sync_using_effective_child_env() {
        for (override_value, inherited, expected_calls) in [
            (None, None, 1),
            (None, Some("1"), 0),
            (None, Some("0"), 1),
            (Some("1"), None, 0),
            (Some("1"), Some("0"), 0),
            (Some("0"), Some("1"), 1),
            (Some(""), Some("1"), 1),
            (Some("true"), Some("1"), 1),
            (Some(" 1 "), Some("1"), 1),
        ] {
            let mut overrides = HashMap::new();
            if let Some(value) = override_value {
                overrides.insert("INNGEST_DRAIN_ENABLED".to_string(), value.to_string());
            }
            let mut calls = 0;
            sync_function_registry(&overrides, inherited, || {
                calls += 1;
                true
            });
            assert_eq!(
                calls, expected_calls,
                "override={override_value:?}, inherited={inherited:?}"
            );
        }
    }

    #[test]
    fn health_defaults_to_root_and_toml_override_is_preserved() {
        let mut config = Config::default();
        assert_eq!(config.health_endpoint, "/");
        assert_eq!(config.sync_endpoint, "/api/inngest");
        apply_toml_overrides(&mut config, "health_endpoint = \"/custom-health\"").unwrap();
        assert_eq!(config.health_endpoint, "/custom-health");
    }

    #[test]
    fn listener_pids_and_worker_identity_exclude_clients() {
        assert_eq!(parse_listener_pids("42\nnot-a-pid\n0\n"), vec![42]);
        let worker = Config::default().command;
        assert!(is_worker_command("bun run src/serve.ts", &worker));
        assert!(is_worker_command(
            "/opt/homebrew/bin/bun run src/serve.ts",
            &worker
        ));
        assert!(!is_worker_command("pi --port 3111", &worker));
        assert!(!is_worker_command("bun run src/other.ts", &worker));
        assert!(!is_worker_command("bun run src/serve.ts --client", &worker));
    }
    #[test]
    fn default_mappings_include_inngest_proxy_token() {
        let mappings = effective_secret_mappings(&Config::default());
        assert_eq!(mappings.len(), SECRET_MAPPINGS.len());
        assert!(mappings
            .iter()
            .any(|(s, e)| s == "inngest_proxy_sysbus_worker" && e == "INNGEST_PROXY_TOKEN"));
        assert!(mappings
            .iter()
            .any(|(s, e)| s == "front_api_token" && e == "FRONT_API_TOKEN"));
    }

    fn builtins() -> Vec<(String, String)> {
        SECRET_MAPPINGS
            .iter()
            .map(|(s, e)| (s.to_string(), e.to_string()))
            .collect()
    }

    #[test]
    fn config_without_secret_mappings_keeps_builtins_exactly() {
        let mut config = Config::default();
        apply_toml_overrides(&mut config, "port = 3111\n[section]\n# secret_mappings = [\"x=Y\"]\n").unwrap();
        assert!(config.extra_secret_mappings.is_empty());
        assert_eq!(effective_secret_mappings(&config), builtins());
    }

    #[test]
    fn empty_list_and_whitespace() {
        let mut config = Config::default();
        apply_toml_overrides(&mut config, "secret_mappings = []").unwrap();
        assert_eq!(effective_secret_mappings(&config), builtins());
        apply_toml_overrides(&mut config, "secret_mappings = [ \" spaced_name = SPACED \" ]").unwrap();
        assert_eq!(
            config.extra_secret_mappings,
            vec![("spaced_name".to_string(), "SPACED".to_string())]
        );
    }

    #[test]
    fn repeated_destination_last_wins() {
        let mut config = Config::default();
        apply_toml_overrides(&mut config, "secret_mappings = [\"a=DEST\", \"b=DEST\"]").unwrap();
        let dest: Vec<_> = effective_secret_mappings(&config)
            .into_iter()
            .filter(|(_, e)| e == "DEST")
            .collect();
        assert_eq!(dest, vec![("b".to_string(), "DEST".to_string())]);
    }

    #[test]
    fn config_mapping_adds_and_replaces_by_env_var() {
        let mut config = Config::default();
        apply_toml_overrides(
            &mut config,
            "secret_mappings = [\"front_private_read_token=FRONT_API_TOKEN\", \"new_one=NEW_ONE\"] # c\n",
        )
        .unwrap();
        let mappings = effective_secret_mappings(&config);
        let front: Vec<_> = mappings.iter().filter(|(_, e)| e == "FRONT_API_TOKEN").collect();
        assert_eq!(front.len(), 1);
        assert_eq!(front[0].0, "front_private_read_token");
        assert!(mappings.iter().any(|(s, e)| s == "new_one" && e == "NEW_ONE"));
        assert_eq!(mappings.len(), SECRET_MAPPINGS.len() + 1);
    }

    #[test]
    fn any_invalid_secret_mapping_drops_all_extras_not_fatal() {
        for bad in [
            "secret_mappings = [\"no_equals\"]",
            "secret_mappings = [\"=EMPTY\"]",
            "secret_mappings = [\"ok=lower_case\"]",
            "secret_mappings = [\"bad name=GOOD\"]",
            "secret_mappings = [\"ok=1LEADING\"]",
            "secret_mappings = [\"--help=OPTION_LIKE\"]",
            "secret_mappings = [\"-x=OPTION_LIKE\"]",
            "secret_mappings = [\"good=GOOD\", \"bad\"]",
            "secret_mappings = \"not_an_array=X\"",
            "secret_mappings = [\"unterminated=X",
        ] {
            let mut config = Config::default();
            apply_toml_overrides(&mut config, bad).expect(bad);
            assert!(config.extra_secret_mappings.is_empty(), "{bad}");
            assert_eq!(effective_secret_mappings(&config), builtins(), "{bad}");
        }
    }
}

fn shutdown_child(child: &mut Child, signal: CInt, timeout_secs: u64) -> Result<(), DynError> {
    let pid = child.id() as CInt;
    unsafe {
        let _ = kill(pid, signal);
    }

    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        if child.try_wait()?.is_some() {
            return Ok(());
        }

        if Instant::now() >= deadline {
            break;
        }

        thread::sleep(Duration::from_millis(200));
    }

    unsafe {
        let _ = kill(pid, SIGKILL);
    }
    let _ = child.wait();
    Ok(())
}

fn log_exit_status(status: ExitStatus) {
    match status.code() {
        Some(code) => {
            eprintln!("[worker-supervisor] worker exited with code {}", code);
            emit_supervisor_otel(
                "worker.supervisor.worker_exit",
                false,
                "warn",
                Some(&format!("worker exited with code {code}")),
            );
        }
        None => {
            eprintln!("[worker-supervisor] worker exited due to signal");
            emit_supervisor_otel(
                "worker.supervisor.worker_exit",
                false,
                "warn",
                Some("worker exited due to signal"),
            );
        }
    }
}

fn http_request_ok(method: &str, port: u16, endpoint: &str, timeout: Duration) -> bool {
    let endpoint = normalize_endpoint(endpoint);
    let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);

    let mut stream = match TcpStream::connect_timeout(&addr.into(), timeout) {
        Ok(stream) => stream,
        Err(_) => return false,
    };

    if stream.set_read_timeout(Some(timeout)).is_err() {
        return false;
    }
    if stream.set_write_timeout(Some(timeout)).is_err() {
        return false;
    }

    let request = format!(
        "{method} {endpoint} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );

    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    if reader.read_line(&mut status_line).is_err() {
        return false;
    }

    let mut parts = status_line.split_whitespace();
    let _ = parts.next();
    let Some(status_code) = parts.next() else {
        return false;
    };

    match status_code.parse::<u16>() {
        Ok(code) => (200..300).contains(&code),
        Err(_) => false,
    }
}

fn normalize_endpoint(endpoint: &str) -> String {
    if endpoint.starts_with('/') {
        endpoint.to_string()
    } else {
        format!("/{endpoint}")
    }
}

fn install_signal_handlers() {
    let handler = signal_handler as *const () as usize;
    unsafe {
        let _ = signal(SIGTERM, handler);
        let _ = signal(SIGINT, handler);
        let _ = signal(SIGHUP, handler);
    }
}

fn take_signal() -> Option<CInt> {
    let raw = RECEIVED_SIGNAL.swap(0, Ordering::SeqCst);
    if raw == 0 {
        None
    } else {
        Some(raw)
    }
}

fn expand_home(path: &str) -> PathBuf {
    PathBuf::from(expand_tilde(path))
}

fn expand_tilde(path: &str) -> String {
    if path == "~" {
        return env::var("HOME").unwrap_or_else(|_| "~".to_string());
    }

    if let Some(rest) = path.strip_prefix("~/") {
        let home = env::var("HOME").unwrap_or_else(|_| "~".to_string());
        return format!("{home}/{rest}");
    }

    path.to_string()
}

fn expand_path_list(path_value: &str) -> String {
    path_value
        .split(':')
        .map(expand_tilde)
        .collect::<Vec<_>>()
        .join(":")
}
