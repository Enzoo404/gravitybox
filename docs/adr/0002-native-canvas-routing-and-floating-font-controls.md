# ADR-0002: Route-Driven Native Canvas and Decoupled Typography Controls

Status: accepted

When a conversation is selected (manually or via automatic selection on project switch), the third column drives the official client's native Conversation Canvas routing rather than re-implementing a custom transcript renderer; typography settings live in GravityBox's own Settings page and a floating quick-control button in the Conversation Canvas rather than injecting controls into the client's native Settings DOM.

## Considered Options

- **Custom transcript renderer + `agentapi`**: Decoupled from client routing, but loses native interactive approval prompts, inline diffs, artifacts, and model/mention pickers.
- **Injecting settings into native Settings DOM**: Feels built-in, but couples closely to the native Settings sub-tree across client updates.
- **Native Canvas Routing + Dual Decoupled Controls (chosen)**: Preserves 100% of native agent interactions in column 3, isolates prose vs. monospace typography cleanly via scoped CSS variables, and keeps settings persistence and UI decoupled from native Settings page changes.

## Consequences

- Project switching and conversation selection must map smoothly to the client's SPA navigation/selection targets and gracefully degrade if a conversation route is unavailable.
- Typography styles must target prose containers and code/diff containers separately via explicit CSS selectors so monospace code alignment is preserved.
