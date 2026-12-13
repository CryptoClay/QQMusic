import type { OpenedCollection } from '../lib/collectionHistory';
import { useRememberScrollX } from '../lib/hooks';
import { Link } from '../lib/router';
import { Cover, SectionTitle } from './ui';

export function CollectionStrip({ items, title, rowKey }: {
  items: OpenedCollection[]; title: string; rowKey: string;
}) {
  const row = useRememberScrollX(rowKey);
  if (!items.length) return null;
  return <section aria-label={title}>
    <SectionTitle>{title}</SectionTitle>
    <div ref={row} className="collection-strip no-scrollbar">
      {items.map(item => <Link key={item.to} to={item.to} aria-label={item.title}
        className="group min-w-0">
        <Cover src={item.cover} alt="" icon={item.kind === 'album' ? 'disc' : 'playlist'}
          className="aspect-square w-full transition-opacity group-hover:opacity-80" />
        <span className="mt-1.5 block truncate text-sm font-semibold" title={item.title}>{item.title}</span>
        {item.subtitle && <span className="block truncate text-xs text-muted">{item.subtitle}</span>}
      </Link>)}
    </div>
  </section>;
}
