const symbolIconMap: Record<string, string> = {
  function: 'sym-function',
  call: 'sym-function',
  'call-signature': 'sym-function',
  method: 'sym-method',
  class: 'sym-class',
  struct: 'sym-class',
  constructor: 'sym-constructor',
  'construct-signature': 'sym-constructor',
  interface: 'sym-interface',
  trait: 'sym-interface',
  type: 'sym-type-alias',
  'type-alias': 'sym-type-alias',
  schema: 'sym-type-alias',
  enum: 'sym-enum',
  'enum-member': 'sym-enum',
  property: 'sym-property',
  field: 'sym-field',
  variable: 'sym-variable',
  constant: 'sym-variable',
  descriptor: 'sym-variable',
  declaration: 'sym-variable',
  namespace: 'sym-namespace',
  branch: 'sym-namespace',
  module: 'sym-namespace',
};

export function symbolIconId(kind: string): string {
  return symbolIconMap[kind.toLowerCase()] ?? 'sym-namespace';
}
