#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // `gitduda agent-hook` / `gitduda agent-run`: native headless CLI subcommands
    // for multi-agent checkpoints and commit attribution. Checked before
    // `--mcp-stdio` so flags forwarded to child commands via `agent-run -- ...`
    // are not intercepted.
    if let Some(code) = gitduda_lib::run_agent_cli(&args) {
        std::process::exit(code);
    }
    // `gitduda --mcp-stdio`: run as an MCP stdio bridge to the running app's
    // MCP server instead of opening a window (for MCP clients that only
    // speak stdio).
    if args.iter().any(|a| a == "--mcp-stdio") {
        std::process::exit(gitduda_lib::run_mcp_stdio_bridge());
    }
    gitduda_lib::run()
}
