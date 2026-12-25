#!/usr/bin/env bash
# Makes every size of the app icon from the three drawings beside this file (talos-icon.svg, -32.svg, -16.svg).
#
#   bash assets/brand/make-icons.sh                 makes the icons and puts them in place
#   bash assets/brand/make-icons.sh --preview DIR   only writes pictures into DIR that show the old icon beside the new one
#
# Runs on a Mac with Google Chrome (or CHROME=/path/to/a/chrome) and python3. Everything is made in a temporary folder and
# checked there; a file in the repo is replaced only when all of them are right.
set -eu

die() { echo "make-icons: $*" >&2; exit 1; }

MODE=icons
OUT=""
case "$#:${1:-}" in
  0:) ;;
  2:--preview) MODE=preview; OUT="$2"; [ -n "$OUT" ] || die "--preview needs a folder" ;;
  *) die "usage: make-icons.sh [--preview DIR]" ;;
esac

[ "$(uname -s)" = Darwin ] || die "this needs a Mac (sips and Google Chrome)"
command -v python3 >/dev/null || die "python3 is missing"
command -v sips >/dev/null || die "sips is missing"
if [ -z "${CHROME:-}" ]; then
  for c in "/Applications/Google Chrome.app" "$HOME/Applications/Google Chrome.app"; do
    if [ -x "$c/Contents/MacOS/Google Chrome" ]; then CHROME="$c/Contents/MacOS/Google Chrome"; break; fi
  done
fi
[ -n "${CHROME:-}" ] && [ -x "$CHROME" ] || die "Google Chrome is missing"

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/talos-icons.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
if [ "$MODE" = preview ]; then
  mkdir -p "$OUT"
  OUT="$(cd "$OUT" && pwd)"
fi

python3 -I - "$MODE" "$REPO" "$TMP" "$CHROME" "$OUT" <<'PY'
import base64, os, re, shutil, signal, struct, subprocess, sys, time, zlib

MODE, REPO, TMP, CHROME, OUT = sys.argv[1:6]
BRAND = os.path.join(REPO, 'assets/brand')
ORANGE, BLACK = '#D9692B', '#141110'
BEFORE = 'e1797c5decdfca7cbd2eb02910042a1abd9a57a9'  # the last commit with the old icon, for --preview
IOS = 'apps/mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512.png'
SPLASH = 'apps/mobile/ios/App/App/Assets.xcassets/Splash.imageset/splash.png'
MAC = 'apps/desktop/Resources/talos-icon-mac-1024.png'
MAC_SMALL = [('mac-%d.png' % s, 'apps/desktop/Resources/talos-icon-mac-%d.png' % s) for s in (32, 16)]
WEB = ('assets/brand/', 'apps/web/public/brand/talos/')
SIG = b'\x89PNG\r\n\x1a\n'


def fail(text):
    sys.exit('make-icons: ' + text)


# ---- PNG and ICO files -------------------------------------------------------------------------------------------------

def chunk(kind, data):
    return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data) & 0xFFFFFFFF)


def write_png(path, width, height, channels, lines):
    """`lines` is the picture's rows, each with its filter byte in front."""
    head = struct.pack('>IIBBBBB', width, height, 8, {3: 2, 4: 6}[channels], 0, 0, 0)
    with open(path, 'wb') as f:
        f.write(SIG + chunk(b'IHDR', head) + chunk(b'IDAT', zlib.compress(lines, 9)) + chunk(b'IEND', b''))


def read_png(path):
    """Width, height, channels, the rows, and the still filtered data."""
    with open(path, 'rb') as f:
        data = f.read()
    if data[:8] != SIG:
        fail('%s is not a PNG' % path)
    at, packed, head = 8, b'', None
    while at < len(data):
        size, kind = struct.unpack('>I4s', data[at:at + 8])
        if kind == b'IHDR':
            head = struct.unpack('>IIBBBBB', data[at + 8:at + 8 + size])
        elif kind == b'IDAT':
            packed += data[at + 8:at + 8 + size]
        at += 12 + size
    if not head or head[2] != 8 or head[3] not in (2, 6) or head[6] != 0:
        fail('%s has a PNG kind this script does not read' % path)
    width, height, n = head[0], head[1], {2: 3, 6: 4}[head[3]]
    raw, step = zlib.decompress(packed), width * n
    rows, before = [], bytearray(step)
    for y in range(height):
        kind = raw[y * (step + 1)]
        line = bytearray(raw[y * (step + 1) + 1:(y + 1) * (step + 1)])
        if kind == 1:
            for x in range(n, step):
                line[x] = (line[x] + line[x - n]) & 255
        elif kind == 2:
            line = bytearray((a + b) & 255 for a, b in zip(line, before))
        elif kind == 3:
            for x in range(step):
                line[x] = (line[x] + (((line[x - n] if x >= n else 0) + before[x]) >> 1)) & 255
        elif kind == 4:
            for x in range(step):
                a, b, c = (line[x - n], before[x], before[x - n]) if x >= n else (0, before[x], 0)
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[x] = (line[x] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        rows.append(line)
        before = line
    return width, height, n, rows, raw


def drop_alpha(path):
    width, height, n, rows, _ = read_png(path)
    if n == 4:
        out = bytearray()
        for row in rows:
            flat = bytearray(width * 3)
            for k in range(3):
                flat[k::3] = row[k::4]
            out += b'\0' + flat
        write_png(path, width, height, 3, bytes(out))


def write_ico(path, pictures):
    at, heads, body = 6 + 16 * len(pictures), b'', b''
    for size, name in pictures:
        with open(name, 'rb') as f:
            data = f.read()
        heads += struct.pack('<BBBBHHII', size, size, 0, 0, 1, 32, len(data), at)
        at += len(data)
        body += data
    with open(path, 'wb') as f:
        f.write(struct.pack('<HHH', 0, 1, len(pictures)) + heads + body)


# ---- Chrome ------------------------------------------------------------------------------------------------------------

runs = [0]


def chrome(args, stdout, done):
    """Runs Chrome until it ends or `done()` holds: on some Macs it writes its answer and then stays open."""
    runs[0] += 1
    command = [CHROME, '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
               '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-component-update',
               '--use-mock-keychain', '--password-store=basic', '--force-color-profile=srgb',
               '--user-data-dir=' + os.path.join(TMP, 'chrome%d' % runs[0])] + args
    with open(stdout, 'wb') as out, open(os.path.join(TMP, 'chrome.log'), 'ab') as log:
        run = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=out, stderr=log, start_new_session=True)
        try:
            limit = time.time() + 90
            while run.poll() is None and time.time() < limit and not done():
                time.sleep(0.3)
        finally:
            for sig in (signal.SIGTERM, signal.SIGKILL):
                try:
                    os.killpg(run.pid, sig)
                except (ProcessLookupError, PermissionError):
                    break
                time.sleep(0.5)
            run.wait()
    if not done():
        with open(os.path.join(TMP, 'chrome.log'), 'rb') as log:
            sys.stderr.write(log.read()[-1500:].decode('utf-8', 'replace') + '\n')
        fail('Chrome gave no complete picture')


def ends_with(path, tail):
    try:
        with open(path, 'rb') as f:
            return f.read().rstrip().endswith(tail)
    except OSError:
        return False


def raster(jobs, folder):
    """Draws each (name, svg, size) on a canvas of exactly that size: a window has a smallest size, a canvas has none."""
    page = ['<!doctype html><meta charset="utf-8"><body>']
    for name, svg, size in jobs:
        page.append('<img data-name="%s" data-size="%d" src="data:image/svg+xml;base64,%s">'
                    % (name, size, base64.b64encode(svg.encode()).decode()))
    page.append('''<script>
onload = () => {
  const made = [...document.images].map((img) => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = Number(img.dataset.size)
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height)
    return `[[${img.dataset.name} ${canvas.toDataURL('image/png').split(',')[1]}]]`
  })
  document.body.textContent = made.join(' ')
}
</script>''')
    html, dom = os.path.join(TMP, 'raster.html'), os.path.join(TMP, 'raster.txt')
    with open(html, 'w') as f:
        f.write('\n'.join(page))
    chrome(['--virtual-time-budget=10000', '--dump-dom', 'file://' + html], dom, lambda: ends_with(dom, b'</html>'))
    with open(dom) as f:
        made = dict(re.findall(r'\[\[(\S+) ([A-Za-z0-9+/=]+)\]\]', f.read()))
    os.makedirs(folder, exist_ok=True)
    for name, _, _ in jobs:
        if name not in made:
            fail('Chrome did not draw %s' % name)
        with open(os.path.join(folder, name), 'wb') as f:
            f.write(base64.b64decode(made[name]))


# ---- The pictures ------------------------------------------------------------------------------------------------------

def drawing(name):
    with open(os.path.join(BRAND, name)) as f:
        text = f.read()
    view = [float(v) for v in re.search(r'viewBox="([^"]+)"', text).group(1).split()]
    return view[:3], re.search(r'<g id="head".*</g>', text, re.S).group(0)


def rounded(x, y, side):
    """The outline of an Apple icon: straight sides that run into the corner without a visible start."""
    r = side * 186 / 824
    a, b, c, d, e, f, g = (r * k for k in (1.52866, 1.08849, 0.8542, 0.6507, 0.0702, 0.3727, 0.1661))
    # three curves; at (d, e) and (e, d) both curves run in the same direction, so no corner shows there
    corner = [(a, 0), (b, 0), (c, 0), (d, e), (f, g), (g, f), (e, d), (0, c), (0, b), (0, a)]
    turns = [corner, [(p, side - q) for p, q in corner[::-1]], [(side - p, side - q) for p, q in corner],
             [(side - p, q) for p, q in corner[::-1]]]
    path = ''
    for n, turn in enumerate(turns):
        t = ['%.3f,%.3f' % (x + p, y + q) for p, q in turn]
        path += '%s%s C%s %s %s C%s %s %s C%s %s %s ' % tuple(['L' if n else 'M'] + t)
    return path + 'Z'


def tile(name, shape='rounded', view=None, margin=0.0, place=''):
    """`shape` is 'square' (orange to the edge) or 'rounded'; `margin` is the empty part on each side."""
    (x, y, side), head = drawing(name)
    if view:
        x, y, side = view
    pad = side * margin / (1 - 2 * margin)
    box = '%g %g %g %g' % (x - pad, y - pad, side + 2 * pad, side + 2 * pad)
    ground = ('<rect x="%g" y="%g" width="%g" height="%g" fill="%s"/>' % (x, y, side, side, ORANGE) if shape == 'square'
              else '<path d="%s" fill="%s"/>' % (rounded(x, y, side), ORANGE))
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="%s" %s>%s%s</svg>' % (box, place or 'width="1024" height="1024"', ground, head)


BIG, MID, SMALL = 'talos-icon.svg', 'talos-icon-32.svg', 'talos-icon-16.svg'
# the launch screen: the tile is 360 of 1024 px in the middle, the same as in apps/web/index.html
LAUNCH = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">'
          '<rect width="1024" height="1024" fill="%s"/>%s</svg>' % (BLACK, tile(BIG, place='x="332" y="332" width="360" height="360"')))
# name, drawing, size, has see-through corners
ICONS = [
    ('ios.png', tile(BIG, 'square'), 1024, False),
    ('mac.png', tile(BIG, margin=100 / 1024), 1024, True),
    # the Mac's own small sizes, with fewer lines (build-app.sh takes them for the .icns)
    ('mac-32.png', tile(MID, margin=100 / 1024), 32, True),
    ('mac-16.png', tile(SMALL, margin=100 / 1024), 16, True),
    ('splash.png', LAUNCH, 1024, False),
    ('talos-icon-1024.png', tile(BIG), 1024, True),
    ('talos-icon-512.png', tile(BIG), 512, True),
    ('talos-icon-192.png', tile(BIG), 192, True),
    ('talos-icon-48.png', tile(MID), 48, True),
    ('talos-icon-32.png', tile(MID), 32, True),
    ('talos-icon-16.png', tile(SMALL), 16, True),
    ('apple-touch-icon.png', tile(BIG, 'square'), 180, False),
    # Android may cut this one to a circle of 80 percent: the whole head is inside that circle
    ('talos-icon-maskable-512.png', tile(BIG, 'square', view=(277, 22, 700)), 512, False),
]


def near(pixel, color, by=14):
    return all(abs(a - int(color[k:k + 2], 16)) <= by for a, k in zip(pixel, (1, 3, 5)))


def check(path, size, clear):
    name = os.path.basename(path)
    width, height, n, rows, _ = read_png(path)
    if (width, height) != (size, size):
        fail('%s is %dx%d, not %d' % (name, width, height, size))
    if n != (4 if clear else 3):
        fail('%s should %s transparency' % (name, 'have' if clear else 'have no'))
    dot = lambda x, y: rows[int(y * size)][int(x * size) * n:int(x * size) * n + n]
    if clear:
        if any(dot(x, y)[3] > 40 for x in (0, 0.9999) for y in (0, 0.9999)):
            fail('%s has filled corners' % name)
        if dot(0.5, 0.5)[3] != 255:
            fail('%s is see-through in the middle' % name)
    elif not near(dot(0, 0), BLACK if name == 'splash.png' else ORANGE):
        fail('%s has the wrong color in the corner' % name)
    inset = 0.14 if name.startswith('mac') else 0.345 if name == 'splash.png' else 0.06
    by = 60 if size <= 16 else 14  # at 16 px a dot beside the head is mixed with its line
    if not near(dot(inset, 0.5), ORANGE, by) or not near(dot(1 - inset, 0.5), ORANGE, by):
        fail('%s has no orange ground' % name)
    dark = sum(near(row[x * n:x * n + 3], BLACK, 24) for row in rows for x in range(0, size, max(1, size // 64)))
    share = dark / float(size * len(range(0, size, max(1, size // 64))))
    if share < (0.03 if size <= 16 else 0.08):  # at 16 px most black dots are mixed with a line
        fail('%s shows no head (%.0f%% black)' % (name, share * 100))
    seen = subprocess.run(['sips', '-g', 'pixelWidth', '-g', 'pixelHeight', '-g', 'hasAlpha', path], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, universal_newlines=True, check=True).stdout
    for want in ('pixelWidth: %d' % size, 'pixelHeight: %d' % size, 'hasAlpha: %s' % ('yes' if clear else 'no')):
        if want not in seen:
            fail('sips does not agree that %s has %s' % (name, want))


NEW = os.path.join(TMP, 'new')
raster([(name, svg, size) for name, svg, size, _ in ICONS], NEW)
for name, _, size, clear in ICONS:
    if not clear:
        # refuse a picture that is see-through somewhere, then leave the channel out: Apple wants none in an iPhone icon
        if any(min(row[3::4]) < 255 for row in read_png(os.path.join(NEW, name))[3]):
            fail('%s is see-through somewhere' % name)
        drop_alpha(os.path.join(NEW, name))
    check(os.path.join(NEW, name), size, clear)
write_ico(os.path.join(NEW, 'favicon.ico'), [(s, os.path.join(NEW, 'talos-icon-%d.png' % s)) for s in (16, 32, 48)])
print('made and checked %d pictures and favicon.ico' % len(ICONS))

if MODE == 'icons':
    targets = [('ios.png', IOS), ('splash.png', SPLASH), ('mac.png', MAC)]
    for folder in WEB:
        targets += [(n, folder + n) for n in ('talos-icon-1024.png', 'talos-icon-512.png', 'talos-icon-192.png', 'talos-icon-32.png',
                                              'talos-icon-16.png', 'apple-touch-icon.png', 'talos-icon-maskable-512.png', 'favicon.ico')]
    missing = [t for _, t in targets if not os.path.isfile(os.path.join(REPO, t))]
    if missing:
        fail('not in the repo any more: ' + ', '.join(missing))
    targets += MAC_SMALL  # new files the first time
    for name, target in targets:
        path = os.path.join(REPO, target)
        shutil.copyfile(os.path.join(NEW, name), path + '.new')
        os.replace(path + '.new', path)
        print('  ' + target)
    sys.exit(0)

# ---- The comparison ----------------------------------------------------------------------------------------------------

OLD = os.path.join(TMP, 'old')
os.makedirs(OLD)
for name, source in (('ios.png', IOS), ('mac.png', MAC), ('splash.png', SPLASH), ('talos-icon-32.png', WEB[0] + 'talos-icon-32.png'),
                     ('talos-icon-16.png', WEB[0] + 'talos-icon-16.png')):
    got = subprocess.run(['git', '-C', REPO, 'show', BEFORE + ':' + source], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
    if got.returncode or got.stdout[:8] != SIG:
        fail('the old %s is not in this copy of the repo (commit %s)' % (source, BEFORE[:9]))
    with open(os.path.join(OLD, name), 'wb') as f:
        f.write(got.stdout)

BOTH = (('old', 'Today'), ('new', 'New'))
STYLE = '''*{box-sizing:border-box;margin:0}
body{font:15px -apple-system,Helvetica,sans-serif;color:#1c1c1e;background:#f2f2f4;position:relative;overflow:hidden}
h2{font-size:22px;font-weight:600;text-align:center}
.row{display:flex;justify-content:center;gap:60px}
#end{position:absolute;left:0;width:100%;height:10px;background:#00ff80}'''
# made-up apps: a color and a simple sign each
APPS = [('Calendar', '#e5484d', '31'), ('Weather', '#3b9eff', '&#9728;'), ('Recipes', '#f5a524', '&#9832;'), ('Walks', '#30a46c', '&#9650;'),
        ('Books', '#8e6bd8', '&#9776;'), ('Budget', '#0b7285', '&#8853;'), ('Garden', '#5b8c2a', '&#10047;'), ('Photos', '#d6409f', '&#9679;'),
        ('Music', '#e93d82', '&#9834;'), ('Letters', '#5b7083', '&#9993;'), ('Lamps', '#ffb224', '&#10022;')]


def shot(name, width, height, body, style='', scale=2):
    """Writes DIR/name.png. The page is `height` tall and then has a green line: seeing it proves that nothing was cut off."""
    html, png = os.path.join(TMP, name + '.html'), os.path.join(TMP, name + '.png')
    with open(html, 'w') as f:
        f.write('<!doctype html><meta charset="utf-8"><title>%s</title><style>%s%s</style><body style="width:%dpx;height:%dpx">%s'
                '<div id="end" style="top:%dpx"></div></body>' % (name, STYLE, style, width, height + 10, body, height))
    chrome(['--window-size=%d,%d' % (width, height + 260), '--force-device-scale-factor=%d' % scale, '--virtual-time-budget=4000',
            '--screenshot=' + png, 'file://' + html], os.path.join(TMP, 'shot.txt'), lambda: ends_with(png, b'IEND\xaeB`\x82'))
    w, h, n, rows, raw = read_png(png)
    if w != width * scale or h <= height * scale + 5:
        fail('%s.png came out as %dx%d' % (name, w, h))
    if not near(rows[height * scale + 5][20 * n:20 * n + 3], '#00ff80', 40) or near(rows[height * scale - 6][20 * n:20 * n + 3], '#00ff80', 40):
        fail('%s.png is cut off' % name)
    done = os.path.join(TMP, name + '.done.png')
    write_png(done, w, height * scale, n, raw[:height * scale * (w * n + 1)])
    shutil.copyfile(done, os.path.join(OUT, name + '.png'))
    print('  ' + os.path.join(OUT, name + '.png'))


def app(size, picture, sign, color, label, ink):
    inner = ('<img src="%s" style="width:100%%;height:100%%;display:block">' % picture if picture
             else '<span style="font-size:%dpx;color:#fff;line-height:%dpx">%s</span>' % (size // 2, size, sign))
    return ('<div style="text-align:center;font-size:11px;color:%s"><div style="width:%dpx;height:%dpx;margin:0 auto 5px;'
            'background:%s;clip-path:path(\'%s\')">%s</div>%s</div>'
            % (ink, size, size, color, rounded(0, 0, size), inner, label))


def phone(which, dark):
    cells = [app(60, '', s, c, n, '#fff') for n, c, s in APPS]
    cells.insert(5, app(60, which + '/ios.png', '', 'none', 'Talos', '#fff'))
    ground = 'linear-gradient(160deg,#141a2b,#05060a)' if dark else 'linear-gradient(160deg,#9cc4ea,#e9b9a5)'
    return ('<div style="width:390px;height:500px;border-radius:54px 54px 0 0;border:10px solid #000;border-bottom:0;background:%s;'
            'padding:14px 22px"><div style="color:#fff;font-weight:600;padding:0 12px 34px">9:41</div>'
            '<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:26px 0">%s</div></div>' % (ground, ''.join(cells)))


def pair(draw, width):
    return ''.join('<div style="width:%dpx"><h2 style="margin:26px 0 18px">%s</h2>%s</div>' % (width, t, draw(w)) for w, t in BOTH)


for dark in (False, True):
    shot('home-screen-dark' if dark else 'home-screen-light', 960, 570, '<div class="row">%s</div>' % pair(lambda w: phone(w, dark), 390))


def dock(which):
    others = ''.join('<div style="padding:7px">%s</div>' % app(56, '', s, c, '', '#fff') for _, c, s in APPS[:4])
    rest = ''.join('<div style="padding:7px">%s</div>' % app(56, '', s, c, '', '#fff') for _, c, s in APPS[4:8])
    talos = '<img src="%s/mac.png" style="width:70px;height:70px;display:block">' % which
    return ('<div style="background:linear-gradient(120deg,#48639c,#b06a86);padding:70px 0 12px;border-radius:12px"><div style="display:flex;'
            'width:max-content;height:84px;margin:auto;padding:7px 10px;border-radius:24px;background:rgba(255,255,255,.32)">%s%s%s</div></div>'
            % (others, talos, rest))


shot('mac-dock', 860, 520, ''.join('<div style="width:760px;margin:auto"><h2 style="padding:20px 0 12px">%s</h2>%s</div>' % (t, dock(w))
                                   for w, t in BOTH))


def tabs(which, dark):
    bar, front, ink = ('#202124', '#3c4043', '#e8eaed') if dark else ('#dee1e6', '#ffffff', '#202124')
    one = '<div style="display:flex;align-items:center;gap:9px;width:200px;height:34px;padding:0 12px;border-radius:9px 9px 0 0;%s">%s%s</div>'
    dot = '<span style="width:16px;height:16px;border-radius:8px;background:%s"></span>'
    return ('<div style="background:%s;color:%s;font-size:12px;padding:8px 10px 0;display:flex;width:660px">%s%s%s</div>'
            '<div style="background:%s;width:660px;height:34px;margin-bottom:14px"></div>'
            % (bar, ink, one % ('', dot % '#30a46c', 'Garden notes'),
               one % ('background:' + front, '<img src="%s/talos-icon-32.png" style="width:16px;height:16px">' % which, 'Talos'),
               one % ('', dot % '#3b9eff', 'Weather'), front))


shot('browser-tab', 760, 500, '<div style="width:660px;margin:auto">%s</div>' % ''.join(
    '<h2 style="padding:20px 0 12px">%s</h2>%s%s' % (t, tabs(w, False), tabs(w, True)) for w, t in BOTH))

shot('new-icon-large', 1100, 1100, '<img src="new/talos-icon-1024.png" style="display:block;width:1024px;height:1024px;margin:0 38px;'
     'position:absolute;top:38px">', scale=1)


def small(which):
    out = ''
    for size in (32, 16):
        name = '%s/talos-icon-%d.png' % (which, size)
        out += ('<div style="display:flex;align-items:center;gap:40px;margin-bottom:24px"><div style="width:90px;text-align:right">%d px</div>'
                '<img src="%s" width="%d" height="%d"><img src="%s" width="320" height="320" style="image-rendering:pixelated"></div>'
                % (size, name, size, size, name))
    return out


# one dot of the picture is one dot of the file here, so the small ones are at their real size
shot('small-sizes', 1180, 770, '<div class="row">%s</div>' % pair(small, 530), scale=1)
shot('launch-screen', 960, 760, '<div class="row">%s</div>' % pair(
    lambda w: '<div style="width:320px;height:660px;margin:auto;border-radius:44px;background:%s;display:flex;align-items:center">'
              '<img src="%s/splash.png" style="width:320px"></div>' % (BLACK, w), 390))
PY
