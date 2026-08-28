import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@/test/render';
import { mockPathname } from '@/test/route-state';
import { NavLink } from './nav-link';

describe('NavLink', () => {
  beforeEach(() => {
    mockPathname('/home');
  });

  it('renders a real anchor to its destination', () => {
    render(<NavLink label="Home" href="/home" icon="home" />);
    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute('href', '/home');
  });

  it('marks the current route', () => {
    render(<NavLink label="Home" href="/home" icon="home" />);
    expect(screen.getByRole('link')).toHaveAttribute('aria-current', 'page');
  });

  it('matches on equality by default', () => {
    mockPathname('/activity/field-ops/17');
    render(<NavLink label="Activity" href="/activity" icon="activity" />);
    expect(screen.getByRole('link')).not.toHaveAttribute('aria-current');
  });

  it('matches on prefix when asked to', () => {
    mockPathname('/activity/field-ops/17');
    render(<NavLink label="Activity" href="/activity" icon="activity" prefix />);
    expect(screen.getByRole('link')).toHaveAttribute('aria-current', 'page');
  });

  /*
    Collapsed drops the visible label, so the accessible name has to come from somewhere
    else or the rail becomes a column of unlabelled icons for anyone not using a pointer.
    The tooltip covers pointers; `aria-label` covers everything else.
  */
  it('keeps an accessible name when collapsed to an icon', () => {
    render(<NavLink label="Approvals" href="/approvals" icon="approvals" collapsed />);
    const link = screen.getByRole('link', { name: 'Approvals' });
    expect(link).toHaveAttribute('href', '/approvals');
    expect(link).not.toHaveTextContent('Approvals');
  });
});
