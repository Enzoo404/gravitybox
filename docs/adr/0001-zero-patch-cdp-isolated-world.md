# ADR-0001: Zero-Patch Loopback CDP Isolated World Extension

Status: accepted

We extend the official Antigravity desktop client's main window into a pure three-column layout with custom conversation typography by building incrementally on GravityBox's loopback (`127.0.0.1`) CDP isolated-world architecture and local official `ConversationService`, rather than patching `app.asar` or confining the UI to an isolated MCP App `global` iframe.

## Considered Options

- **Patch `app.asar`**: Directly modifying the Electron bundle breaks official signatures, is overwritten on every client update, and risks integrity/anti-tamper violations.
- **MCP App `global` view**: 100% compliant, but runs in a separate iframe under the Plugins tab rather than transforming the primary client window, and cannot host native approval cards, diffs, or `@`-mentions inside its own canvas.
- **GravityBox Loopback CDP Isolated World (chosen)**: Leaves all official binaries untouched, operates strictly over verified loopback CDP + local official endpoints with zero cloud polling, and lets us reshape the primary client window while keeping full native functionality.

## Consequences

- Relies on Antigravity running with a loopback remote-debugging port (`DevToolsActivePort` / GravityBox safe-restart flow).
- Layout DOM selectors must be guarded defensively and paired with a one-click fallback to native layout if an upstream client release alters DOM structure.
