import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { TestIntlProvider } from '../test/intl';
import { IdentityProjectionList } from './IdentityProjectionList';

function renderList(projection: Record<string, unknown> | undefined) {
  return render(
    <TestIntlProvider>
      <IdentityProjectionList projection={projection} />
    </TestIntlProvider>,
  );
}

describe('IdentityProjectionList', () => {
  it('says so for an absent or empty projection', () => {
    renderList(undefined);
    expect(screen.getByText('No identity claims projected onto this profile.')).toBeInTheDocument();
    renderList({});
    expect(screen.getAllByText('No identity claims projected onto this profile.')).toHaveLength(2);
  });

  it('shows strings as they are and other values as JSON, null included', () => {
    renderList({ email: 'a@example.com', verified: true, groups: ['x', 'y'], address: { city: 'Lisbon' }, nothing: null });
    expect(screen.getByText('a@example.com')).toBeInTheDocument();
    expect(screen.getByText('true')).toBeInTheDocument();
    expect(screen.getByText('["x","y"]')).toBeInTheDocument();
    expect(screen.getByText('{"city":"Lisbon"}')).toBeInTheDocument();
    expect(screen.getByText('null')).toBeInTheDocument();
  });

  it('renders an HTML-looking value as text, never as markup', () => {
    const { container } = renderList({ name: '<img src=x onerror=alert(1)>' });
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  it('lists a __proto__ claim as an ordinary claim', () => {
    const projection = JSON.parse('{"__proto__": "x", "sub": "s1"}') as Record<string, unknown>;
    renderList(projection);
    expect(screen.getByText('__proto__')).toBeInTheDocument();
    expect(screen.getByText('s1')).toBeInTheDocument();
  });
});
