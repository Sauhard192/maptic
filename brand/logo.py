"""Maptic logo generator: python3 brand/logo.py (from the repo root).

Three stacked ridge lines, an even vertical rhythm: every line has the same
weight on the flats and every flat gap is the same. Each lower line's peak
steps left (LEFTS), so the peaks make a slanted line, and the up-slopes are
drawn thinner (LEFT_SLOPE) so the lines don't crowd where they step closer.
Every bend is softened by a small fillet (ROUND); the line ends stay square.
"""
import math, re

PROFILE = (10, 12, 10, 6, 5, 10)  # left flat, run up, rise, run down, drop, right flat
WEIGHTS = [4.5, 4.5, 4.5]
GAP = 4.5
LEFTS = [13, 10, 7]  # each line's left flat; the right flat takes up the rest
LEFT_SLOPE = 3  # vertical weight of the up-slopes (the flats and down-slopes use WEIGHTS)
ROUND = 1.5  # fillet at each peak and base bend
SIZE = 48

def profile(left, run, rise, drun, drop, right):
    x1 = left; x2 = x1 + run; x3 = x2 + drun; x4 = x3 + right
    return [(0, 0), (x1, 0), (x2, -rise), (x3, -rise + drop), (x4, -rise + drop)]

def fmt(v): return f"{round(v, 3):g}"

def meet(p1, p2, p3, p4):
    """Where line p1-p2 crosses line p3-p4."""
    (x1, y1), (x2, y2), (x3, y3), (x4, y4) = p1, p2, p3, p4
    d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4)
    a = x1 * y2 - y1 * x2
    b = x3 * y4 - y3 * x4
    return ((a * (x3 - x4) - (x1 - x2) * b) / d, (a * (y3 - y4) - (y1 - y2) * b) / d)

def strip(prof, y, t, ts):
    """A line: the profile at y down to its copy t lower, with the up-slope only ts deep."""
    down = lambda p, o: (p[0], p[1] + o)
    a = meet(down(prof[0], t), down(prof[1], t), down(prof[1], ts), down(prof[2], ts))
    b = meet(down(prof[1], ts), down(prof[2], ts), down(prof[2], t), down(prof[3], t))
    outline = prof + [down(prof[4], t), down(prof[3], t), b, a, down(prof[0], t)]
    return rounded([(x, py + y) for x, py in outline], ROUND, square={0, 4, 5, 9})

def rounded(pts, r, square):
    """A closed path through pts, each corner not in square cut by a quadratic fillet of radius r."""
    d = ""
    for i, p in enumerate(pts):
        if i in square or r <= 0:
            d += f" L{fmt(p[0])} {fmt(p[1])}"
            continue
        a, c = pts[i - 1], pts[(i + 1) % len(pts)]
        la, lc = math.dist(a, p), math.dist(p, c)
        k = min(r, la / 2, lc / 2)
        s = (p[0] + (a[0] - p[0]) * k / la, p[1] + (a[1] - p[1]) * k / la)
        e = (p[0] + (c[0] - p[0]) * k / lc, p[1] + (c[1] - p[1]) * k / lc)
        d += f" L{fmt(s[0])} {fmt(s[1])} Q{fmt(p[0])} {fmt(p[1])} {fmt(e[0])} {fmt(e[1])}"
    return "M" + d[2:] + "Z"

rise = PROFILE[2]
width = sum(PROFILE[i] for i in (0, 1, 3, 5))
def line_profile(left):
    l, run, r, drun, drop, right = PROFILE
    return profile(left, run, r, drun, drop, width - left - run - drun)
height = rise + sum(WEIGHTS) + GAP * (len(WEIGHTS) - 1)
ox = (SIZE - width) / 2
oy = (SIZE - height) / 2 + rise
transform = f"translate({fmt(ox)} {fmt(oy)})"

bands, y = [], 0
for t, left in zip(WEIGHTS, LEFTS):
    bands.append(strip(line_profile(left), y, t, LEFT_SLOPE))
    y += t + GAP
mark = "".join(bands)

def svg(d, fill="currentColor", rule=""):
    r = f' fill-rule="{rule}"' if rule else ""
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {SIZE} {SIZE}"><path fill="{fill}"{r} transform="{transform}" d="{d}"/></svg>'

if __name__ == "__main__":
    open("brand/maptic-mark.svg", "w").write(svg(mark))
    # The favicon turns white on dark browser tabs.
    open("public/favicon.svg", "w").write(svg(mark, fill="#101318").replace(
        f'viewBox="0 0 {SIZE} {SIZE}">',
        f'viewBox="0 0 {SIZE} {SIZE}"><style>@media (prefers-color-scheme: dark) {{ path {{ fill: #fff }} }}</style>', 1))
    open("brand/maptic-lockup.svg", "w").write(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 172 48"><path fill="#101318" transform="{transform}" d="{mark}"/>'
        '<text x="56" y="32.5" font-family="Inter, Helvetica Neue, Helvetica, Arial, sans-serif" font-size="24" font-weight="600" letter-spacing="-0.5" fill="#101318">Maptic</text></svg>')
    # The top bar's mark.
    html = open("index.html").read()
    logo = f'<svg class="logo-mark" viewBox="0 0 {SIZE} {SIZE}" aria-hidden="true"><path fill="currentColor" transform="{transform}" d="{mark}"/></svg>'
    html, n = re.subn(r'<svg class="logo-mark".*?</svg>', lambda m: logo, html, count=1, flags=re.S)
    assert n == 1
    open("index.html", "w").write(html)
