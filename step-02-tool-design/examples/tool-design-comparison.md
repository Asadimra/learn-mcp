# Good and bad tool design

The production `create_note` tool has a clear name, a description that explains when to use it and what it returns, and a precise schema: a required title and body with length limits, plus optional bounded tags. These details help the model recognize a request to save a note and provide valid arguments.

The example `do_thing` tool has no description and accepts only an optional, unconstrained `value`. Its name does not say what action it performs, and its schema does not identify the title or body a note needs. The model has little basis for choosing it or preparing useful arguments, so calls are more likely to be ambiguous or incomplete.

The bad tool is an isolated teaching example. It is not imported or registered by the production MCP server.
