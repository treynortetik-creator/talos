// The made-up password of a shared page: three of 256 short words. The Share sheet and the bridge (share_page) use the same list.
const words = `acorn air ant arch apple apron arm arrow atlas attic autumn badge bag ball bark barn
base basin bat beach bean bear bed bee bell belt berry bike bird blue boat book
boot box bread brick brush bud bug bus cake camp cap card cart cat cave chair
chalk charm chest chip clay cliff clock cloud coat coin cold comb cone corn crab cup
dance dark dawn day desk dog door dot dove draw drum duck dust earth egg elk
fan farm fern field fin fire fish flag flat floor flower fog fork fox frog fruit
game gate gem gift glass gold grain grape grass green gum hair hand harp hat hill
home honey hook horn horse house ice ink jar jet jump key kite lake lamp land
leaf light lime line lion log lunch map milk mint moon moss mouse mud nest night
north nut oak oat ocean onion orange owl paint palm paper park path pear pen pine
pink pipe plant plum pond pool post rain red reed ring river road rock roof rope
sand sea seed shell ship shoe shop sky snow soap sock song spoon star stone sun
table tail tent tide tile toast tooth town train tree truck tune wall water wave wind
wing wood wool yard yellow zebra forked bend bench block bowl bridge brown cable cloth coast
coral crow deer dream drop doorbell dune eagle echo flame float frost glow gray grove heart
island jewel juice ladder lemon melon metal mist olive patch peach pearl pilot plate sail smile`.split(/\s+/)

export const makePagePassword = (): string =>
  Array.from(globalThis.crypto.getRandomValues(new Uint8Array(3)), (n) => words[n]).join(' ')
