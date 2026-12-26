# Step 03 notes

## MCP prompts and skills

The `summarize_notes` prompt gives a user a reusable starting message. The user selects it and can provide a tag. It tells the model to list and read note resources, or use the notes tools when resources are unavailable.

MCP prompts are less common because users must know to select them and client interfaces vary in how they expose them. Users can also ask for a summary directly in chat.

In [step 10](../step-10-skills-over-mcp/), a skill provides instructions for a repeatable procedure. The model can choose a relevant skill from its description and load its full instructions when needed, subject to the client's approval rules. This keeps the procedure available alongside the server's tools and lets supporting clients use the same instructions without requiring users to find a prompt menu. Support varies by client, so keep the tools usable on their own.

## Feature choices

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model can find notes on demand, choose the creation order and page size, and continue with a cursor. |
| `get_note` | Tool | The model can fetch a known note by ID when resource access is unavailable. |
| `create_note` | Tool | Creating a note changes stored data. The model calls it when the user asks to save a note. |
| `delete_note` | Tool | Deleting a specific note changes stored data. Its description limits use to an explicit request to remove that note. |
| `note://{id}` | Resource template | Each note has a stable address. The host or user can select it for context, and `resources/read` returns its title, tags and body. `resources/list` supplies the available addresses. |
| `summarize_notes` | Prompt | The user can select a reusable summary request and optionally supply a tag. The message directs the model to retrieve notes and summarize them. |

The list-changed notification tells subscribed clients to refresh their resource list after creation or deletion. The KV indexes and notification hook support the features internally and do not need separate tools or prompts.

## Suggested changes

Keep all four tools. `get_note` overlaps with the resource read, and `list_notes` overlaps with resource listing. That overlap is useful for clients that do not expose resources. Prefer the resource when a user wants to attach a note, and the tools when the model needs to find or retrieve notes itself.

No feature needs to move now. If summarization grows into a repeatable procedure across several tools, consider a skill in step 10. Keep the small prompt for users who want an explicit menu choice.
