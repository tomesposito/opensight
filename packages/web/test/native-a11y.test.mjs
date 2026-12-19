import assert from 'node:assert/strict';
import test from 'node:test';
import { contrastRatio, seriesCue } from '../build/test/native-a11y.js';
import { DARK_THEME, LIGHT_THEME, PALETTES } from '../build/test/themes.js';

test('native contrast uses WCAG relative luminance in either foreground order', () => {
  assert.equal(contrastRatio('#000000', '#FFFFFF'), 21);
  assert.equal(contrastRatio('#19384a', '#19384A'), 1);
  assert.equal(contrastRatio('#ff0000', '#ffffff').toFixed(2), '4.00');
  assert.equal(contrastRatio('#ffffff', '#777777').toFixed(2), '4.48');
  assert.equal(contrastRatio('#777777', '#ffffff'), contrastRatio('#ffffff', '#777777'));
});

test('native contrast rejects malformed colors on either side', () => {
  for (const color of ['white', '#fff', '#12345678', '123456', '#ff00gg', ' #000000', null]) {
    assert.throws(() => contrastRatio(color, '#ffffff'), /#rrggbb/);
    assert.throws(() => contrastRatio('#000000', color), /#rrggbb/);
  }
});

for (const [name, theme] of [['light', LIGHT_THEME], ['dark', DARK_THEME]]) {
  test(`native ${name} text meets 4.5:1 against both surface and background`, () => {
    assert.ok(contrastRatio(theme.textColor, theme.surface) >= 4.5);
    assert.ok(contrastRatio(theme.textColor, theme.background) >= 4.5);
  });
}

for (const [name, palette] of Object.entries(PALETTES)) {
  test(`native ${name} series have 3:1 contrast or a unique non-color cue`, () => {
    const { surface } = name === 'dusk' ? DARK_THEME : LIGHT_THEME;
    const cues = palette.map((_, i) => seriesCue(i));
    for (const [i, color] of palette.entries()) {
      const unique = cues.every((cue, j) => j === i || cue.dash !== cues[i].dash || cue.marker !== cues[i].marker);
      const ratio = contrastRatio(color, surface);
      assert.ok(ratio >= 3 || unique, `${color} has only ${ratio.toFixed(2)}:1 contrast on ${surface} and repeats a cue`);
    }
  });
}

test('color is never the only cue for any built-in line or area palette index', () => {
  const count = Math.max(...Object.values(PALETTES).map(palette => palette.length));
  const cues = Array.from({ length: count }, (_, i) => seriesCue(i));
  assert.equal(new Set(cues.map(cue => cue.marker)).size, count);
  assert.equal(new Set(cues.map(cue => cue.dash)).size, count);
});
