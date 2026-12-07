# GravityBox Workspace Extension

Domain vocabulary for extending GravityBox with a zero-patch three-column project/conversation workspace layout and conversation typography controls inside the official Google Antigravity desktop client.

## Language

**Workspace Layout Mode**:
The structural presentation of projects, conversations, and the active conversation canvas inside the client window (`three-column` or `native`).
_Avoid_: Sidebar hack, three-bar mode

**Project**:
A named configuration scoping one or more local folders or Git repositories along with isolated agent permissions.
_Avoid_: Workspace, folder group

**Unassigned Project**:
The dedicated fallback group (`outside-of-project`) holding conversations not bound to any project, pinned at the bottom of the project column.
_Avoid_: Orphan group, no-project folder

**Conversation**:
A distinct user-agent interaction thread carrying immutable creation metadata, user annotations (title, pinned, archived), and a live run state.
_Avoid_: Chat, thread, session

**Running Conversation**:
A conversation whose current run state is `RUN_STATE_RUNNING`, prioritized for automatic selection when switching projects.
_Avoid_: Busy chat, live session

**Conversation Page**:
A bounded slice of conversations fetched incrementally as the user scrolls the conversation column, preventing UI stalls across large histories.
_Avoid_: Chunk, batch

**Conversation Canvas**:
The primary third column where message history, inline diffs, approval prompts, and continued chatting occur.
_Avoid_: Chat box, right pane

**Conversation Typography**:
Independent font family and font size preferences governing prose content versus monospace code blocks and diffs within the Conversation Canvas.
_Avoid_: Global UI font, theme text

**Isolated World Bridge**:
The loopback-only CDP execution boundary used to render layout enhancements and typography styles inside the client without altering official application binaries.
_Avoid_: Binary patch, asar mod, DOM hack
