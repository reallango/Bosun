P = 'docs/create-your-own-widget.md'
s = open(P).read()


def sub(old, new):
    global s
    assert old in s, old[:200]
    s = s.replace(old, new, 1)


# The block list of a layout view.
sub("""`credentials`, `gates`, `terminal`, `files` (level 30).""",
    """`credentials`, `gates`, `terminal`, `files` (level 30), `camera` (level 36), `columns` and `upload` (level 36).""")

# The camera block: the picture may be turned, drawn by the browser only.
sub("""```json
{ "type": "camera", "mode": "live" }
{ "type": "camera", "mode": "latest", "history": true }
```""",
    """```json
{ "type": "camera", "mode": "live" }
{ "type": "camera", "mode": "latest", "history": true }
{ "type": "camera", "mode": "latest", "rotate": "{datasets.summary.camera.rotation}",
  "flipX": "{datasets.summary.camera.flipHorizontal}", "flipY": "{datasets.summary.camera.flipVertical}" }
```""")

# A new section, next to the camera's small pictures.
sub("""Inline commands: `command` is the POSIX/Linux command and `windowsCommand` its old Windows alias.""",
    """### Columns, upload and download (level 36)

Two blocks that lay a page out, and one action kind that saves a file:

```json
{ "type": "columns", "columns": [
  { "width": 2, "blocks": [{ "type": "camera", "mode": "latest" }] },
  { "width": 1, "blocks": [{ "type": "text", "text": "Idle" }] }
] }
{ "type": "upload", "action": "upload_file", "label": "Upload a print file", "accept": ".gcode,.gco",
  "params": { "folder": "context.folder" }, "overwrite": "overwrite", "choices": ["start"] }
```

`columns` holds 2 or 3 columns, each as wide as the share it asks for (`width` 1-3, default 1): side by side while the
block itself is at least 720 px wide, and stacked in the order they are written below that, so a phone shows them one
after another. A `columns` block cannot hold another one, not even inside a section or a tab of one of its columns.
Everything that walks blocks walks into it — validation, screens, dataset references, the actions a person can reach,
the public spec and the settings an editor declares — so a block inside a column behaves exactly like one at the top.

`upload` is one file at a time into one of the widget's `upload` actions: a button and a drop area, progress, a cancel
button and whatever the server says, on success and on failure. The file's own name fills the action's `name`
parameter, and a block may not set that parameter itself. `params` fills the action's other parameters from the
context (`{context.folder}` or `literal:<text>`), `choices` lists up to four boolean parameters shown as checkboxes,
and `accept` is the file type list the picker and the drop area offer. On 409 `CONFLICT` (the action's
`stream.conflictExitCode`) the block asks "Replace <name>?" and sends the file again with the `overwrite` parameter
true, which must name a boolean parameter of the action. `widget_id` is always sent — it names the widget instance
whose settings fill `stream.args`, and the audit entry — `confirm=1` only after the person answered the action's own
confirmation, and the screen's datasets are refreshed after a successful upload. The block hides itself when the
caller may not run the action, and it works with a finger as well as with a mouse.

A `download` action is a button like any other: as a row action of a list or a table, and in a `buttons` block, it
saves the file through the widget-streams route, with the row's own parameters, `widget_id`, and `confirm=1` only when
the action declares a confirmation. It keeps the icon and the place in the row menu that other row actions have, and a
download that fails says why instead of opening a blank tab.

Inline commands: `command` is the POSIX/Linux command and `windowsCommand` its old Windows alias.""")

# The level 36 row.
sub("""Also `stream.args` on an `upload` or `download` action""",
    """Also the `columns` layout block (2 or 3 columns with width shares, side by side at 720 px and wider, stacked below, never nested) and the `upload` layout block (one file at a time into an `upload` action, with progress, cancel, the action's own `name` parameter filled from the file, `params`, `choices` and "Replace <name>?" on a 409 through the action's `overwrite` parameter); a `download` action used as a row action or in a `buttons` block saves the file; and `rotate`, `flipX` and `flipY` on a `camera` block, which turn the picture with CSS only, the frames themselves unchanged. Also `stream.args` on an `upload` or `download` action""")

open(P, 'w').write(s)
print('ok')
