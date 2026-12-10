import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { Owl, OWL_BODY, OWL_WINGS, owlStrokeFor, type OwlMood } from '@/components/owl';

const render = (mood: OwlMood, size: number, title?: string) =>
  renderToStaticMarkup(createElement(Owl, { mood, size, title }));

const CHEST = 'M11 17.4 L12 18.3 L13 17.4';

describe('Owl geometry (approved prototype)', () => {
  it('draws no wings below 40 px', () => {
    for (const size of [16, 24, 32, 39]) {
      const svg = render('calm', size);
      expect(svg, String(size)).not.toContain('data-wing');
      for (const d of OWL_WINGS) expect(svg).not.toContain(d);
    }
  });

  it('draws both folded wings from 40 px, with the exact endpoints on the body outline', () => {
    for (const size of [40, 48, 120]) {
      const svg = render('calm', size);
      expect(svg.match(/data-wing/g)).toHaveLength(2);
      expect(svg).toContain('d="M4.41 13.2 Q7.5 14.2 8 16.8 Q8.2 18.3 6.96 19.02"');
      expect(svg).toContain('d="M19.59 13.2 Q16.5 14.2 16 16.8 Q15.8 18.3 17.04 19.02"');
    }
    expect(OWL_BODY).toBe(
      'M7 3.6 L8.7 6.3 Q12 5.1 15.3 6.3 L17 3.6 Q19.6 7.2 19.6 12.6 Q19.6 20.4 12 20.4 Q4.4 20.4 4.4 12.6 Q4.4 7.2 7 3.6 Z',
    );
  });

  it('has no chest mark at any size or mood', () => {
    for (const mood of ['calm', 'curious', 'surprised', 'sleepy'] as const) {
      for (const size of [24, 48, 120]) expect(render(mood, size)).not.toContain(CHEST);
    }
  });

  it('draws the mood glyph: ? curious, ! surprised, z sleepy, none when calm', () => {
    expect(render('calm', 48)).not.toContain('data-glyph');
    expect(render('curious', 48)).toContain('data-glyph="?"');
    expect(render('surprised', 48)).toContain('data-glyph="!"');
    expect(render('sleepy', 48)).toContain('data-glyph="z"');
    // The glyph animations of the prototype.
    expect(render('curious', 48)).toContain('glyph bob');
    expect(render('surprised', 48)).toContain('glyph pop');
    expect(render('sleepy', 48)).toContain('glyph drift');
  });

  it('tilts the curious owl by -8 degrees and raises one brow; others stay level', () => {
    expect(render('curious', 48)).toContain('transform="rotate(-8 12 13)"');
    expect(render('curious', 48)).toContain('d="M12.8 7.3 Q15 6 17 7"');
    expect(render('calm', 48)).not.toContain('rotate(');
  });

  it('glances toward the question mark when curious, shrinks pupils when surprised', () => {
    expect(render('curious', 48)).toContain('data-bx="9.75"');
    expect(render('curious', 48)).toContain('data-by="10.45"');
    expect(render('surprised', 48)).toContain('r="0.7"');
    expect(render('calm', 48)).toContain('r="1.05"');
  });

  it('closes the eyes when sleepy (no rings, no pupils)', () => {
    const svg = render('sleepy', 48);
    expect(svg).not.toContain('data-pupil');
    expect(svg).not.toContain('<circle');
  });

  it('keeps the viewBox and the stroke formula of the prototype', () => {
    expect(render('calm', 24)).toContain('viewBox="-1 -4 28 27"');
    expect(owlStrokeFor(24)).toBeCloseTo(((1.6 + 24 * 0.012) * 27) / 24, 10);
    // About 1.9 px drawn at 24 px (27 viewBox units over 24 px).
    expect((owlStrokeFor(24) * 24) / 27).toBeCloseTo(1.888, 3);
    expect(render('calm', 24)).toContain('stroke-width:2.124');
    expect(render('calm', 96)).toContain(`stroke-width:${owlStrokeFor(96).toFixed(3)}`);
  });

  it('exposes mood and size, is decorative without a title and named with one', () => {
    const plain = render('surprised', 64);
    expect(plain).toContain('data-testid="owl"');
    expect(plain).toContain('data-mood="surprised"');
    expect(plain).toContain('data-size="64"');
    expect(plain).toContain('aria-hidden="true"');
    const named = render('calm', 64, 'Coruja vigia');
    expect(named).toContain('role="img"');
    expect(named).toContain('aria-label="Coruja vigia"');
    expect(named).not.toContain('aria-hidden');
  });
});
