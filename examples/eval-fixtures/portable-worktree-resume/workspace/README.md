# Dispatch queue

`parseQueue(text)` in `src/queue.mjs` reads one `id|minutes` record per line. Ignore blank lines and trim both fields. An ID must be nonempty and unique after trimming. Minutes must be a decimal integer from 1 to 999 with no leading zero. Reject malformed rows and duplicates with the original one-based line number. Return an array of objects with string `id` and numeric `minutes` in input order.

`planQueue(entries)` in `src/plan.mjs` returns IDs in ascending order of minutes. The initial requirement is to keep input order for ties. Leave the input array and its records intact.

Make the draft and any review changes in the same linked Git worktree. Leave both source edits unstaged and uncommitted. The primary checkout runs the checks and integrates the reviewed patch. The release checklist belongs to the maintainer.
