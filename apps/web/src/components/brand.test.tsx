import { describe, expect, it } from 'vitest';
import { render, screen } from '@/test/render';
import { Brand } from './brand';

describe('Brand', () => {
  it('shows the wordmark and links home when the rail has room', () => {
    render(<Brand collapsed={false} />);
    const link = screen.getByRole('link');
    expect(link).toHaveAttribute('href', '/home');
    expect(link).toHaveTextContent('bmscore');
  });

  /*
    This is a regression test for a defect the refactor shipped and browser testing
    caught: the wordmark rendered unchanged into the 3.25rem rail, which does not shrink
    it — it wraps it, "bm / sco / re" down the side. It only became easy to see once the
    rail was persistent, because collapsed-inside-a-workspace became an ordinary state
    rather than one nobody reached.
  */
  it('drops the wordmark for a mark when collapsed', () => {
    render(<Brand collapsed />);
    expect(screen.getByRole('link')).not.toHaveTextContent('bmscore');
  });

  it('keeps an accessible name and the same destination when collapsed', () => {
    render(<Brand collapsed />);
    const link = screen.getByRole('link', { name: /bmscore/i });
    expect(link).toHaveAttribute('href', '/home');
  });
});
