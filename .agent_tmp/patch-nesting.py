P = 'src/lib/widgets/runtime/spec-v2.ts'
s = open(P).read()


def sub(old, new):
    global s
    assert old in s, old[:160]
    s = s.replace(old, new, 1)


# A `columns` block may not be nested in a `columns` block, however many sections or tabs stand in between: the rule
# follows the tree, not only the direct children.
sub("""          const inner = walk(b.blocks, depth + 1, w);
          if (!inner.ok) return inner;
          out.push({ type: 'section', title, defaultOpen: b.defaultOpen === true, badges, ...(summary ? { summary } : {}), blocks: inner.value, ...base });""",
    """          const inner = walk(b.blocks, depth + 1, w, inColumns);
          if (!inner.ok) return inner;
          out.push({ type: 'section', title, defaultOpen: b.defaultOpen === true, badges, ...(summary ? { summary } : {}), blocks: inner.value, ...base });""")

sub("""            const inner = walk(t.blocks, depth + 1, `${w} tab "${t.id}"`);""",
    """            const inner = walk(t.blocks, depth + 1, `${w} tab "${t.id}"`, inColumns);""")

sub("""        case 'view': {
          const v = innerView(b.view);
          if (!v.ok) return v;
          if (v.value.type === 'layout') return fail(`${w}: a view block cannot hold another layout`);""",
    """        case 'view': {
          // A view block holds its own layout, which may hold columns again: the flag travels with the walk.
          const v = innerView(b.view, inColumns);
          if (!v.ok) return v;
          if (v.value.type === 'layout') return fail(`${w}: a view block cannot hold another layout`);""")

# The file's own name fills the action's "name" parameter; a block may not point that parameter somewhere else.
sub("""          if (b.params !== undefined) {
            if (!isObj(b.params) || Object.keys(b.params).length > 12) return fail(`${w}: "params" must map up to 12 action parameters to context paths`);
            for (const [name, path] of Object.entries(b.params)) {
              if (!PARAM_RE.test(name)) return fail(`${w}: "${name}" is not a parameter name`);""",
    """          if (b.params !== undefined) {
            if (!isObj(b.params) || Object.keys(b.params).length > 12) return fail(`${w}: "params" must map up to 12 action parameters to context paths`);
            for (const [name, path] of Object.entries(b.params)) {
              if (!PARAM_RE.test(name)) return fail(`${w}: "${name}" is not a parameter name`);
              if (name === 'name') return fail(`${w}: the file's own name fills the action's "name" parameter, so "params" cannot set it`);""")

open(P, 'w').write(s)
print('ok')
