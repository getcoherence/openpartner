// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { ProgramDescription } from '../lib/ProgramDescription.js';

describe('ProgramDescription', () => {
  it('shows bold text and bullets as elements, and markup as text', () => {
    const { container } = render(
      <ProgramDescription text={'**What is it?**\nA tool.\n\n- One\n- **Two** <img src=x onerror=alert(1)>'} />,
    );
    expect(container.textContent).not.toContain('*');
    expect([...container.querySelectorAll('strong')].map((e) => e.textContent)).toEqual(['What is it?', 'Two']);
    expect(container.querySelectorAll('p')).toHaveLength(1);
    expect(container.querySelector('p br')).not.toBeNull();
    expect([...container.querySelectorAll('li')].map((e) => e.textContent)).toEqual([
      'One',
      'Two <img src=x onerror=alert(1)>',
    ]);
    expect(container.querySelector('img')).toBeNull();
  });
});
