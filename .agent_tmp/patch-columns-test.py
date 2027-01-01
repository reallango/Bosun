P = 'src/lib/widgets/runtime/spec-columns.test.ts'
s = open(P).read()

old = """    }, variants: [{ script: 'put' }], stream: { script: 'put', maxBytes: 2048 } },
    { id: 'download_file', label: 'Download', permission: 'dk.view', kind: 'download', params: {
      path: { type: 'string', pattern: '^[a-z./]{1,40}$' },
    }, variants: [{ script: 'put', args: { name: 'param.path' } }], stream: { script: 'put' } },"""
new = """    }, stream: { script: 'put', maxBytes: 2048 } },
    { id: 'download_file', label: 'Download', permission: 'dk.view', kind: 'download', params: {
      path: { type: 'string', pattern: '^[a-z./]{1,40}$' },
    }, stream: { script: 'put' } },"""
assert old in s
s = s.replace(old, new, 1)
open(P, 'w').write(s)
print('ok')
