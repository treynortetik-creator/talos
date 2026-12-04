// SHA-256 of the exact commands the kit's settings template (kit/templates/dot-claude/settings.json) has ever written for a script under
// hooks/: its current text and every earlier version in git. A hook in an agent folder's settings is a KIT hook, and so may be removed
// when its script is gone, only when the SHA-256 of its WHOLE command is on this list: never because part of it looks like one. Hashes, not the
// shell text (that text is the kit's, not a sentence of this app's). Regenerate when the template changes: every command of the template's
// current text is checked against this list in apps/bridge/test/repair-stale.test.ts, which fails until it is.
export const KIT_HOOK_COMMAND_HASHES: readonly string[] = [
  '973bb0f1e23b0fbb3e8b7051511aa3e7080bdeda21e63c46fca96cf7131bb2c4',
  'e4f81f45464bf59ad90886db8dfd5d3d4b6e2744875353a65e70e9787dcd0541',
  '686f297feb304c6c1f288ca31eeb8ae71de7b3f428b7372bb57caf6facf2fcd1',
  'ca8491419eb6e3bf02e0616ac3639dcdee38013acdee9493938fab378a38fe3d',
  'aa3c250595ef90c747a17de854113b4a95738686c1c0bb042259477b02717ff8',
  'cd949a3cfca00ea9bf442620d20dfaab08248deb31c735b6c221beeffd66343b',
  'dc336e0e842e1079e2fa5a1709f41959db85ed2f8232db6a729bde64cd9d81b6',
  'c2ec28edd63208a99573ac0934c048f03955d2dfc514623ffdf0b5514b2d803f',
  '84980512c25dbddd82ddc9e087b11749ee66ed8435795e3e50cb9d5164dd8b14',
  '238817f2cc8f0fe2db41f07fbec1a259bb4b7a0ebd7c141d22262e88f049ef7b',
  '879dbbcf1414674d2fb49463b26d4908dbb9a7ef5fbf051851902c5ffc845799',
  '02b1860a84c7cdb1bc1b818f89372142d1a4418c521b0c23a8819c86af392c94',
  '6b988ff1f22b35e546ed4d721dcae85b492d50eb89bd927cc31ace5844e60af9',
  '0e038ae4fefdc863e15c1da721027cba73b847c44fd8fe5668cad28ab1639c3e',
  '1bb97fd20460917ea89bfd574928fcdd047fe691f934443917b4af4135d2ca9c',
  '984888dceecbc4ae65a8940baff46701d1fad9ea77b7eb1dbbe69315c9242729',
  '0dc363e50945d531bb6eff102156cf45d2a0b1e0d81405436deb695f9d37cef9',
  'ac4af52bff25f4b0b3cd71c47e676d8978bd9b89b573cbc1a48f976fccf740df',
  '52d8befc382bd37b486a7870d0284bfd75b8545368cacac15a44368fb561ab03',
  '0dac84ea72ffa55bfc6d01406094964e094a24a653d5ea55e76b1c58c2024dc0',
  'f4435c4dda04383e3b1254c1dcb59cf5a8110e9da6f12bdcc73d43c0258bc533',
  '7e7238517f355a5ddab9c04352c08a0ad41ad03e6f3705eb0923471a77300938',
  'd01253ae0871ddb1e77e5cfdf7e0761a977d0eb7c1e7938b11dbfc3a494b938a',
  '08999d71178817fd4bffb5c0750e9a5ed084e997ec6f8bbffd7ad7b2b25483bb',
  '5c8524bbe9d94692e79a06b462ae315997fe15b5be1b49666868c6d1ecf35980',
]
