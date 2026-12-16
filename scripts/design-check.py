# The review's "Done when" list, as a check that can be re-run.
import io, re, glob, sys

CSS  = ['public/shared/theme.css', 'public/shared/rules.css',
        'public/backoffice/style.css', 'public/backoffice/login.css',
        'public/client/style.css']
MARK = glob.glob('public/*/*.html') + glob.glob('public/*/*.js')
ALLOWED_SIZES   = {'16', '14', '12', '10'}
ALLOWED_WEIGHTS = {'400', '500'}
OVERLINES = ('.eyebrow', '.brand .tag', 'h2.sec', '.lg-brand .s', '.overline', '.brand')

fail = []
def check(name, bad, shown=8):
    if bad:
        fail.append(name)
        print('FAIL  %s  (%d)' % (name, len(bad)))
        for b in bad[:shown]: print('        ' + str(b))
    else:
        print('pass  %s' % name)

# 1 — no font size outside 16 / 14 / 12 / 10 px
bad = []
for p in CSS + MARK:
    for m in re.finditer(r'font-size:\s*([0-9.]+)px', io.open(p, encoding='utf-8').read()):
        if m.group(1) not in ALLOWED_SIZES:
            bad.append('%s: %spx' % (p, m.group(1)))
check('no font size outside 16 / 14 / 12 / 10 px', bad)

# 2 — no font weight other than 400 or 500, and no face shipped outside them
bad = []
for p in CSS + MARK:
    for m in re.finditer(r'font-weight:\s*([0-9]{3})', io.open(p, encoding='utf-8').read()):
        if m.group(1) not in ALLOWED_WEIGHTS:
            bad.append('%s: %s' % (p, m.group(1)))
for p in glob.glob('public/shared/fonts/*.woff2'):
    w = re.search(r'-(\d{3})-normal', p).group(1)
    if w not in ALLOWED_WEIGHTS: bad.append('shipped face ' + p)
theme = io.open('public/shared/theme.css', encoding='utf-8').read()
for tok in ('--ash-fw-light', '--ash-fw-semibold', '--ash-fw-bold'):
    if 'var(%s)' % tok in theme: bad.append('token still used: ' + tok)
check('no font weight other than 400 or 500', bad)

# 3 — every selected state is solid green with white text
sel = re.findall(r'([^{}]*(?:\.on|\[aria-selected="true"\]|\.is-selected)[^{}]*)\{([^{}]*)\}',
                 '\n'.join(io.open(p, encoding='utf-8').read() for p in CSS))
bad = []
for selector, body in sel:
    if 'background' not in body: continue           # a rule that only sets text / layout
    ok = 'action-accent' in body or 'accent-hover' in body
    if not ok: bad.append(selector.strip().split('\n')[-1][:70] + ' -> ' + body.strip()[:60])
check('every selected state is solid green', bad)

# 4 — every info or warning box is amber
note = re.search(r'\n\.note\{([^}]*)\}', theme).group(1)
bad = []
if 'surface-tint-warning' not in note: bad.append('.note ground is not amber')
if 'text-warning' not in note:         bad.append('.note ink is not amber')
if '::before' not in theme.split('.note{')[1][:1200]: bad.append('.note has no icon')
for p in ('public/backoffice/style.css', 'public/client/style.css'):
    for m in re.finditer(r'\n\.note\{([^}]*)\}', io.open(p, encoding='utf-8').read()):
        if 'background' in m.group(1) or 'color:' in m.group(1):
            bad.append('%s re-colours .note' % p)
check('every info or warning box is amber', bad)

# 5 — uppercase only on the overline
bad = []
for p in CSS:
    for selector, body in re.findall(r'([^{}]*)\{([^{}]*)\}', io.open(p, encoding='utf-8').read()):
        if 'text-transform:uppercase' not in body.replace(' ', ''): continue
        s = selector.strip().split('\n')[-1].strip()
        if not (any(k in s for k in OVERLINES) or s in OVERLINES):
            bad.append('%s: %s' % (p, s[:60]))
check('uppercase only on the overline', bad)

# 6 — one shared empty state across the three client tables
js = io.open('public/client/client.js', encoding='utf-8').read()
bad = []
if js.count('tbl-empty') < 3: bad.append('not every client table uses tbl-empty')
if "'no bids yet'" in js:     bad.append('My bids still shows a second empty message')
check('one shared empty state', bad)

print('\n%d of 6 checks pass' % (6 - len(fail)))
sys.exit(1 if fail else 0)
