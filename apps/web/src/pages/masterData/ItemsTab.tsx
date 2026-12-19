import { useState, type FormEvent } from 'react';

import { useT } from '../../i18n/LocaleProvider';
import { Badge } from '../../ui/Badge';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Field } from '../../ui/Field';
import { Input } from '../../ui/Input';
import { Table } from '../../ui/Table';
import {
  confirmItemProposals,
  fetchItemProposals,
  fetchItems,
  fetchSupplierItems,
  rejectItemProposals,
  today,
  updateItem,
  updateSupplierItem,
  type Item,
  type ItemProposal,
  type Permissions,
  type SupplierItem,
} from './api';
import styles from './MasterData.module.css';
import { Evidence, formatDecimal, Loaded, useLoad } from './shared';

type Data = { items: Item[]; supplierItems: SupplierItem[]; proposals: ItemProposal[] };

const loadAll = async (co: string): Promise<Data> => {
  const [items, supplierItems, proposals] = await Promise.all([fetchItems(co), fetchSupplierItems(co), fetchItemProposals(co)]);
  return { items, supplierItems, proposals };
};

export function ItemsTab({ co, perms }: { co: string; perms: Permissions }) {
  const { t } = useT();
  const { state, reload } = useLoad(() => loadAll(co), co);
  const [editingItem, setEditingItem] = useState<Item | null>(null);
  const [editingSupplierItem, setEditingSupplierItem] = useState<SupplierItem | null>(null);

  return (
    <Loaded state={state} reload={reload}>
      {(data) => {
        const itemLabel = (id: string | null) => {
          const it = data.items.find((i) => i.id === id);
          return it ? t('md.items.label', { code: it.code, name: it.name }) : '';
        };
        return (
          <>
            {/* A new set of proposals starts with fresh choices. */}
            <MappingQueue key={data.proposals.map((p) => p.id).join()} co={co} perms={perms} data={data} itemLabel={itemLabel} onDecided={reload} />

            <section className={styles.section}>
              <h2>{t('md.items.title')}</h2>
              <Table
                caption={t('md.items.title')}
                hideCaption
                rows={data.items}
                rowKey={(i) => i.id}
                empty={t('md.items.empty')}
                columns={[
                  { key: 'code', header: t('md.items.code'), render: (i) => i.code },
                  { key: 'name', header: t('md.items.name'), render: (i) => i.name },
                  { key: 'unit', header: t('md.items.unit'), render: (i) => i.unit },
                  { key: 'recipe', header: t('md.items.recipe'), render: (i) => t('md.items.recipeValue', { factor: formatDecimal(i.recipe_factor, 0), unit: i.recipe_unit }) },
                  { key: 'vat', header: t('md.lines.vat'), render: (i) => (i.vat_rate === null ? '' : t('md.percent', { value: formatDecimal(i.vat_rate, 0) })), align: 'end' },
                  {
                    key: 'flags',
                    header: t('md.items.flags'),
                    render: (i) => (
                      <div className={styles.actions}>
                        {i.perishable && <Badge tone="info">{t('md.items.perishable')}</Badge>}
                        {i.tracks_expiry && <Badge tone="info">{t('md.items.tracksExpiry')}</Badge>}
                      </div>
                    ),
                  },
                  ...(perms.supplierEdit
                    ? [
                        {
                          key: 'actions',
                          header: <span className="sr-only">{t('md.actions')}</span>,
                          render: (i: Item) => (
                            <Button variant="ghost" onClick={() => setEditingItem(i)}>
                              {t('md.edit')}
                            </Button>
                          ),
                        },
                      ]
                    : []),
                ]}
              />
            </section>

            <section className={styles.section}>
              <h2>{t('md.supplierItems.title')}</h2>
              <Table
                caption={t('md.supplierItems.title')}
                hideCaption
                rows={data.supplierItems}
                rowKey={(s) => s.id}
                empty={t('md.supplierItems.empty')}
                columns={[
                  { key: 'supplier', header: t('md.accounts.supplier'), render: (s) => s.supplierName },
                  { key: 'code', header: t('md.lines.code'), render: (s) => s.supplier_code },
                  { key: 'name', header: t('md.supplierItems.name'), render: (s) => s.supplier_name },
                  { key: 'unit', header: t('md.items.unit'), render: (s) => s.unit },
                  { key: 'item', header: t('md.supplierItems.item'), render: (s) => itemLabel(s.item_id) },
                  { key: 'factor', header: t('md.supplierItems.factor'), render: (s) => formatDecimal(s.conversion_factor, 0), align: 'end' },
                  ...(perms.supplierEdit
                    ? [
                        {
                          key: 'actions',
                          header: <span className="sr-only">{t('md.actions')}</span>,
                          render: (s: SupplierItem) => (
                            <Button variant="ghost" onClick={() => setEditingSupplierItem(s)}>
                              {t('md.edit')}
                            </Button>
                          ),
                        },
                      ]
                    : []),
                ]}
              />
            </section>

            {editingItem && (
              <ItemDialog
                co={co}
                item={editingItem}
                onClose={() => setEditingItem(null)}
                onSaved={() => {
                  setEditingItem(null);
                  reload();
                }}
              />
            )}
            {editingSupplierItem && (
              <SupplierItemDialog
                co={co}
                supplierItem={editingSupplierItem}
                items={data.items}
                onClose={() => setEditingSupplierItem(null)}
                onSaved={() => {
                  setEditingSupplierItem(null);
                  reload();
                }}
              />
            )}
          </>
        );
      }}
    </Loaded>
  );
}

type Choice = { itemId: string; factor: string };

// Unmapped supplier lines with the agent's proposal (or a name + unit
// candidate) next to the printed line they came from. A person picks the
// item and the conversion factor and confirms them in bulk.
function MappingQueue({ co, perms, data, itemLabel, onDecided }: { co: string; perms: Permissions; data: Data; itemLabel: (id: string | null) => string; onDecided: () => void }) {
  const { t } = useT();
  const candidateItem = (p: ItemProposal) => data.supplierItems.find((s) => s.id === p.candidateSupplierItemId)?.item_id ?? null;
  const [choices, setChoices] = useState<Record<string, Choice>>(() =>
    Object.fromEntries(data.proposals.map((p) => [p.id, { itemId: p.proposedItemId ?? candidateItem(p) ?? '', factor: '1' }]))
  );
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const choose = (id: string, patch: Partial<Choice>) => setChoices((prev) => ({ ...prev, [id]: { ...prev[id]!, ...patch } }));
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const ready = [...selected].every((id) => choices[id]?.itemId && choices[id]?.factor);

  const decide = async (confirm: boolean) => {
    setBusy(true);
    setFailed(false);
    const ids = [...selected];
    try {
      if (confirm) {
        const validFrom = today();
        await confirmItemProposals(
          co,
          ids.map((id) => ({ proposalId: id, itemId: choices[id]!.itemId, factor: choices[id]!.factor, validFrom }))
        );
      } else await rejectItemProposals(co, ids);
      setSelected(new Set());
      onDecided();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.section}>
      <h2>{t('md.mapping.title')}</h2>
      <p className={styles.muted}>{t('md.mapping.intro')}</p>
      {failed && <Banner tone="danger">{t('md.mapping.failed')}</Banner>}
      <Table
        caption={t('md.mapping.title')}
        hideCaption
        rows={data.proposals}
        rowKey={(p) => p.id}
        empty={t('md.mapping.empty')}
        columns={[
          ...(perms.supplierEdit
            ? [
                {
                  key: 'select',
                  header: <span className="sr-only">{t('md.mapping.select')}</span>,
                  render: (p: ItemProposal) => (
                    <input type="checkbox" aria-label={t('md.mapping.selectRow', { name: p.name })} checked={selected.has(p.id)} onChange={() => toggle(p.id)} />
                  ),
                },
              ]
            : []),
          { key: 'supplier', header: t('md.accounts.supplier'), render: (p) => p.supplierName ?? '' },
          { key: 'line', header: t('md.mapping.line'), render: (p) => <Evidence source={p.source} document={p.document} quote={p.lineText} /> },
          {
            key: 'proposal',
            header: t('md.mapping.proposal'),
            render: (p) =>
              p.proposedItemId ? (
                <div className={styles.stack}>
                  <span>{itemLabel(p.proposedItemId)}</span>
                  {p.confidence && <span className={styles.muted}>{t('md.mapping.byAgent', { confidence: t(`md.mapping.confidence.${p.confidence}`) })}</span>}
                  {p.quote && <q className={styles.quote}>{p.quote}</q>}
                </div>
              ) : candidateItem(p) ? (
                <span>{t('md.mapping.candidate', { item: itemLabel(candidateItem(p)) })}</span>
              ) : (
                <span className={styles.muted}>{t('md.mapping.none')}</span>
              ),
          },
          ...(perms.supplierEdit
            ? [
                {
                  key: 'item',
                  header: t('md.mapping.item'),
                  render: (p: ItemProposal) => (
                    <select
                      className={styles.select}
                      aria-label={t('md.mapping.itemFor', { name: p.name })}
                      value={choices[p.id]?.itemId ?? ''}
                      onChange={(e) => choose(p.id, { itemId: e.target.value })}
                    >
                      <option value="">{t('md.mapping.chooseItem')}</option>
                      {data.items.map((i) => (
                        <option key={i.id} value={i.id}>
                          {itemLabel(i.id)}
                        </option>
                      ))}
                    </select>
                  ),
                },
                {
                  key: 'factor',
                  header: t('md.supplierItems.factor'),
                  render: (p: ItemProposal) => (
                    <Input
                      aria-label={t('md.mapping.factorFor', { name: p.name, unit: p.unit })}
                      inputMode="decimal"
                      size={6}
                      value={choices[p.id]?.factor ?? ''}
                      onChange={(e) => choose(p.id, { factor: e.target.value })}
                    />
                  ),
                },
              ]
            : []),
        ]}
      />
      {perms.supplierEdit && data.proposals.length > 0 && (
        <div className={styles.actions}>
          <Button variant="primary" busy={busy} disabled={selected.size === 0 || !ready} onClick={() => void decide(true)}>
            {t('md.mapping.confirm', { count: selected.size })}
          </Button>
          <Button variant="danger" busy={busy} disabled={selected.size === 0} onClick={() => void decide(false)}>
            {t('md.mapping.reject', { count: selected.size })}
          </Button>
        </div>
      )}
    </section>
  );
}

function ItemDialog({ co, item, onClose, onSaved }: { co: string; item: Item; onClose: () => void; onSaved: () => void }) {
  const { t } = useT();
  const [name, setName] = useState(item.name);
  const [unit, setUnit] = useState(item.unit);
  const [recipeUnit, setRecipeUnit] = useState(item.recipe_unit);
  const [recipeFactor, setRecipeFactor] = useState(item.recipe_factor);
  const [perishable, setPerishable] = useState(item.perishable);
  const [tracksExpiry, setTracksExpiry] = useState(item.tracks_expiry);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(false);
    try {
      await updateItem(co, item.id, { name, unit, recipeUnit, recipeFactor, perishable, tracksExpiry });
      onSaved();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={t('md.items.editTitle', { code: item.code })}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('md.cancel')}</Button>
          <Button variant="primary" type="submit" form="item-form" busy={busy}>
            {t('md.save')}
          </Button>
        </>
      }
    >
      <form id="item-form" className={styles.form} onSubmit={(e) => void submit(e)}>
        {failed && <Banner tone="danger">{t('md.saveFailed')}</Banner>}
        <Field label={t('md.items.name')}>{(f) => <Input {...f} required value={name} onChange={(e) => setName(e.target.value)} />}</Field>
        <Field label={t('md.items.unit')}>{(f) => <Input {...f} required value={unit} onChange={(e) => setUnit(e.target.value)} />}</Field>
        <Field label={t('md.items.recipeUnit')}>{(f) => <Input {...f} required value={recipeUnit} onChange={(e) => setRecipeUnit(e.target.value)} />}</Field>
        <Field label={t('md.items.recipeFactor')} hint={t('md.items.recipeFactorHint')}>
          {(f) => <Input {...f} required inputMode="decimal" value={recipeFactor} onChange={(e) => setRecipeFactor(e.target.value)} />}
        </Field>
        <label className={styles.check}>
          <input type="checkbox" checked={perishable} onChange={(e) => setPerishable(e.target.checked)} />
          {t('md.items.perishable')}
        </label>
        <label className={styles.check}>
          <input type="checkbox" checked={tracksExpiry} onChange={(e) => setTracksExpiry(e.target.checked)} />
          {t('md.items.tracksExpiry')}
        </label>
      </form>
    </Dialog>
  );
}

function SupplierItemDialog({ co, supplierItem, items, onClose, onSaved }: { co: string; supplierItem: SupplierItem; items: Item[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useT();
  const [itemId, setItemId] = useState(supplierItem.item_id);
  const [name, setName] = useState(supplierItem.supplier_name);
  const [unit, setUnit] = useState(supplierItem.unit);
  const [factor, setFactor] = useState(supplierItem.conversion_factor);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(false);
    try {
      await updateSupplierItem(co, supplierItem.id, { itemId, name, unit, factor });
      onSaved();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={t('md.supplierItems.editTitle', { code: supplierItem.supplier_code })}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('md.cancel')}</Button>
          <Button variant="primary" type="submit" form="supplier-item-form" busy={busy}>
            {t('md.save')}
          </Button>
        </>
      }
    >
      <form id="supplier-item-form" className={styles.form} onSubmit={(e) => void submit(e)}>
        {failed && <Banner tone="danger">{t('md.saveFailed')}</Banner>}
        <Field label={t('md.supplierItems.item')}>
          {({ invalid: _invalid, ...f }) => (
            <select {...f} className={styles.select} value={itemId} onChange={(e) => setItemId(e.target.value)}>
              {items.map((i) => (
                <option key={i.id} value={i.id}>
                  {t('md.items.label', { code: i.code, name: i.name })}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label={t('md.supplierItems.name')}>{(f) => <Input {...f} required value={name} onChange={(e) => setName(e.target.value)} />}</Field>
        <Field label={t('md.items.unit')}>{(f) => <Input {...f} required value={unit} onChange={(e) => setUnit(e.target.value)} />}</Field>
        <Field label={t('md.supplierItems.factor')} hint={t('md.supplierItems.factorHint')}>
          {(f) => <Input {...f} required inputMode="decimal" value={factor} onChange={(e) => setFactor(e.target.value)} />}
        </Field>
      </form>
    </Dialog>
  );
}
