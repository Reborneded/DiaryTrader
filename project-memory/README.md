# DiaryTrader project memory

This directory preserves development context across ChatGPT conversations.

## Files

- `PROJECT_STATE.json` - current project state, verified repository baseline, known risks, and next work.
- `CHAT_INDEX.json` - index of recorded conversations and their topics.
- `conversations/` - structured summaries of individual conversations.

## Working rules

1. Treat the repository source on the explicitly selected branch as the source of truth for implemented code.
2. Treat project memory as a record of decisions, reasoning, test outcomes, and unfinished work. It does not override the source code.
3. Distinguish strictly between discussed, planned, attempted, and completed work.
4. Every recorded audit must identify the repository commit it examined.
5. Never infer that a plan was implemented merely because it was agreed.
6. Before technical work in a new conversation, read this directory and then inspect the relevant current source files.
7. Update the project state and add a conversation record after each significant development stage. Do not wait until a chat is nearly full.
8. Do not modify source code, database state, or push implementation changes without the user's explicit authorization.

Conversation records are structured summaries, not guaranteed verbatim exports of ChatGPT transcripts. Preserve source links when available and state clearly when a transcript or shared link could not be accessed.
