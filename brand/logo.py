"""Maptic logo generator: python3 brand/logo.py (from the repo root).

Three stacked ridge lines, each the same mountain profile shifted straight
down: an exact vertical rhythm. Every line has the same weight and every gap
is the same, so the mark reads as three even contour lines.
"""
import re

PROFILE = (10, 12, 10, 6, 5, 10)  # left flat, run up, rise, run down, drop, right flat
WEIGHTS = [4.5, 4.5, 4.5]
GAP = 4.5
SIZE = 48

def profile(left, run, rise, drun, drop, right):
    x1 = left; x2 = x1 + run; x3 = x2 + drun; x4 = x3 + right
    return [(0, 0), (x1, 0), (x2, -rise), (x3, -rise + drop), (x4, -rise + drop)]

def fmt(v): return f"{round(v, 3):g}"

def strip(prof, y, t):
    """The region between the profile at y and at y + t."""
    top = [(x, py + y) for x, py in prof]
    bot = [(x, py + y + t) for x, py in reversed(prof)]
    return "M" + " L".join(f"{fmt(x)} {fmt(y)}" for x, y in top + bot) + "Z"

prof = profile(*PROFILE)
rise = PROFILE[2]
width = prof[-1][0]
height = rise + sum(WEIGHTS) + GAP * (len(WEIGHTS) - 1)
ox = (SIZE - width) / 2
oy = (SIZE - height) / 2 + rise
transform = f"translate({fmt(ox)} {fmt(oy)})"

bands, gaps, y = [], [], 0
for i, t in enumerate(WEIGHTS):
    bands.append(strip(prof, y, t))
    y += t
    if i < len(WEIGHTS) - 1:
        gaps.append(strip(prof, y, GAP))
        y += GAP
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
