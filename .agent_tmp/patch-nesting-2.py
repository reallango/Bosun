P = 'src/lib/widgets/runtime/spec-v2.ts'
s = open(P).read()


def sub(old, new):
    global s
    assert old in s, old[:160]
    s = s.replace(old, new, 1)


sub("""export function validateLayout(
  rawBlocks: unknown, actionIds: ReadonlySet<string>, innerView: ViewValidator, validateFields: (raw: unknown, where: string) => Validated<FieldSpec[]>,
  kinds: ReadonlySet<string> = new Set(), allowGates = false, uploadActions: ReadonlyMap<string, ActionSpec> = new Map()
): Validated<Block[]> {""",
    """export function validateLayout(
  rawBlocks: unknown, actionIds: ReadonlySet<string>, innerView: ViewValidator, validateFields: (raw: unknown, where: string) => Validated<FieldSpec[]>,
  kinds: ReadonlySet<string> = new Set(), allowGates = false, uploadActions: ReadonlyMap<string, ActionSpec> = new Map(),
  /** True when these blocks stand inside a `columns` column: a `columns` block may not be nested in another. */
  inColumns = false
): Validated<Block[]> {""")

sub("""  const walk = (raw: unknown, depth: number, where: string, inColumns = false): Validated<Block[]> => {""",
    """  const walk = (raw: unknown, depth: number, where: string, nested = inColumns): Validated<Block[]> => {""")

sub("""type ViewValidator = (raw: unknown) => Validated<ViewSpec>;""",
    """type ViewValidator = (raw: unknown, inColumns?: boolean) => Validated<ViewSpec>;""")

open(P, 'w').write(s)

P = 'src/lib/widgets/runtime/spec.ts'
s = open(P).read()

sub("""function validateView(raw: unknown, actionIds: ReadonlySet<string>, v2 = false, rowTargetIds?: ReadonlySet<string>, kinds: ReadonlySet<string> = new Set(), allowGates = false, imageActions: ReadonlyMap<string, ActionSpec> = new Map(), uploadActions: ReadonlyMap<string, ActionSpec> = new Map()): Validated<ViewSpec> {""",
    """function validateView(raw: unknown, actionIds: ReadonlySet<string>, v2 = false, rowTargetIds?: ReadonlySet<string>, kinds: ReadonlySet<string> = new Set(), allowGates = false, imageActions: ReadonlyMap<string, ActionSpec> = new Map(), uploadActions: ReadonlyMap<string, ActionSpec> = new Map(), inColumns = false): Validated<ViewSpec> {""")

sub("""    const blocks = validateLayout(raw.blocks, actionIds, inner => validateView(inner, actionIds, true, rowTargetIds, kinds, allowGates, imageActions, uploadActions), validateFields, kinds, allowGates, uploadActions);""",
    """    const blocks = validateLayout(raw.blocks, actionIds, (inner, nested) => validateView(inner, actionIds, true, rowTargetIds, kinds, allowGates, imageActions, uploadActions, nested), validateFields, kinds, allowGates, uploadActions, inColumns);""")

open(P, 'w').write(s)
print('ok')
