import type { ReactNode } from 'react';
import { Cover } from './ui';

export function CollectionHeading({ cover, title, portrait = false, details, actions }: {
  cover?: string | null; title: string; portrait?: boolean; details?: ReactNode; actions?: ReactNode;
}) {
  return (
    <div className="collection-heading">
      <Cover src={cover} round={portrait} icon={portrait ? 'user' : 'disc'} alt="" className="collection-heading-art" />
      <div className="min-w-0">
        <h1 className="collection-heading-title">{title}</h1>
        {details && <div className="mt-2 text-sm text-muted sm:text-base">{details}</div>}
        {actions && <div className="collection-heading-actions">{actions}</div>}
      </div>
    </div>
  );
}
