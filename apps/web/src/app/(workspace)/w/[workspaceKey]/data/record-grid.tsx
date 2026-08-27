'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Box, Button, Flex, Icon, Table, Text } from '@chakra-ui/react';
import { LuArrowDown, LuArrowUp, LuTrash2 } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { ScrollFade, useHorizontalOverflow } from '@/components/scroll-fade';
import { Checkbox } from '@/components/ui/checkbox';
import { isSortable } from '@/lib/fields';
import type { PeopleIndex } from '@/lib/people';
import type { FieldView, RecordPage, RecordViewData } from '@/lib/server/api';
import {
  nextPage,
  pageNumber,
  previousPage,
  toSearchParams,
  withSort,
  type TableView,
} from '@/lib/table-view';
import { CellValue } from './cell-value';
import { RecordDrawer } from './record-drawer';
import { deleteRecordsAction, type DeleteRecordsState } from './actions';
import type { LinkOptions } from './field-input';

interface RecordGridProps {
  page: RecordPage;
  fields: FieldView[];
  view: TableView;
  basePath: string;
  workspaceKey: string;
  collectionKey: string;
  /** The organisation directory, id to name, for `user` fields and cells. */
  people: PeopleIndex;
  linkOptions: LinkOptions;
  /** Rendered into the header's trailing cell — the "add field" control. */
  addField: React.ReactNode;
}

/**
 * The table: header, rows, selection, pagination and the selected-row actions.
 *
 * A Client Component because selection and the drawer are local interaction state. The
 * data is handed down from the server component that fetched it; nothing here fetches,
 * and sorting and paging are navigations rather than refetches.
 */
export function RecordGrid({
  page,
  fields,
  view,
  basePath,
  workspaceKey,
  collectionKey,
  people,
  linkOptions,
  addField,
}: RecordGridProps) {
  const router = useRouter();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const [result, setResult] = useState<DeleteRecordsState>({});
  const [pending, startTransition] = useTransition();
  const { ref: scrollRef, hasMore, scrollbarWidth } = useHorizontalOverflow<HTMLDivElement>();
  const headerRef = useRef<HTMLTableSectionElement>(null);
  const [headerHeight, setHeaderHeight] = useState(0);

  // Measured rather than assumed: the header's height follows its contents, and the
  // scrollbar track is offset by exactly this so it starts on the first row.
  useEffect(() => {
    const node = headerRef.current;
    if (!node) return;
    const update = () => setHeaderHeight(node.offsetHeight);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Selection is by record id, and ids do not survive the page changing under it.
  useEffect(() => {
    setSelected(new Set());
  }, [page]);

  const rows = page.records;
  const allSelected = rows.length > 0 && rows.every((row) => selected.has(row.id));
  const someSelected = selected.size > 0 && !allSelected;
  const openRecord: RecordViewData | null = rows.find((row) => row.id === open) ?? null;

  function toggle(id: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function deleteSelected() {
    const formData = new FormData();
    formData.set('workspace_key', workspaceKey);
    formData.set('collection_key', collectionKey);
    for (const id of selected) formData.append('record_id', id);

    startTransition(async () => {
      const outcome = await deleteRecordsAction({}, formData);
      setResult(outcome);
      setSelected(new Set());
    });
  }

  return (
    <>
      {result.error || result.deleted ? (
        <Box flexShrink={0}>
          {result.error ? (
            <FormAlert>{result.error}</FormAlert>
          ) : (
            <FormAlert status="success">
              Deleted {result.deleted} record{result.deleted === 1 ? '' : 's'}.
            </FormAlert>
          )}
        </Box>
      ) : null}

      {/*
        `flex="1" minH={0}` is what makes the rows scroll instead of the page: without
        the zero minimum a flex child refuses to shrink below its content, so the table
        would push the pagination off the bottom of the screen.

        The relative wrapper exists only to anchor the fade. The table hides its
        horizontal scrollbar, so the fade is what says the columns carry on past the
        edge — and it only appears while there is somewhere left to scroll.
      */}
      <Box position="relative" flex="1" minH={0} display="flex" flexDirection="column">
        <Table.ScrollArea
          ref={scrollRef}
          className="table-scroll"
          flex="1"
          minH={0}
          borderTopWidth="1px"
          borderBottomWidth="1px"
          borderColor="border"
          css={{ '--table-header-height': `${headerHeight}px` }}
        >
          <Table.Root size="sm" stickyHeader interactive>
            <Table.Header ref={headerRef}>
              <Table.Row bg="bg.subtle">
                <Table.ColumnHeader width="2.5rem" px={3}>
                  <Checkbox
                    aria-label="Select all rows on this page"
                    checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                    onCheckedChange={(event) =>
                      setSelected(
                        event.checked === true ? new Set(rows.map((row) => row.id)) : new Set(),
                      )
                    }
                  />
                </Table.ColumnHeader>

                {fields.map((field) => {
                  const sorted = view.sort?.field === field.key;
                  const sortable = isSortable(field.type);
                  return (
                    <Table.ColumnHeader key={field.key} whiteSpace="nowrap">
                      <Flex
                        align="center"
                        gap={1}
                        cursor={sortable ? 'pointer' : 'default'}
                        onClick={() => {
                          if (!sortable) return;
                          router.push(`${basePath}${toSearchParams(withSort(view, field.key))}`);
                        }}
                        title={sortable ? undefined : `${field.name} cannot be sorted on its type`}
                      >
                        {field.name}
                        {field.required ? (
                          <Text as="span" color="fg.error" aria-label="required">
                            *
                          </Text>
                        ) : null}
                        {sorted ? (
                          <Icon asChild boxSize={3}>
                            {view.sort?.direction === 'asc' ? <LuArrowUp /> : <LuArrowDown />}
                          </Icon>
                        ) : null}
                      </Flex>
                    </Table.ColumnHeader>
                  );
                })}

                <Table.ColumnHeader width="3rem" textAlign="center">
                  {addField}
                </Table.ColumnHeader>
              </Table.Row>
            </Table.Header>

            <Table.Body>
              {rows.length === 0 ? (
                <Table.Row>
                  <Table.Cell colSpan={fields.length + 2}>
                    <Text py={8} textAlign="center" fontSize="sm" color="fg.muted">
                      {view.filters.length > 0
                        ? 'No records match these filters.'
                        : 'No records yet.'}
                    </Text>
                  </Table.Cell>
                </Table.Row>
              ) : (
                rows.map((row) => (
                  <Table.Row
                    key={row.id}
                    bg={selected.has(row.id) ? 'bg.emphasized' : undefined}
                    cursor="pointer"
                    /*
                    Selecting a row and opening it are different intentions, so a click
                    inside the select cell must not also open the drawer. The row asks
                    where the click came from rather than the cell calling
                    stopPropagation: stopping the event there also stops the checkbox's
                    own toggle, so the box would refuse to tick.
                  */
                    onClick={(event) => {
                      if ((event.target as HTMLElement).closest('[data-row-select]')) return;
                      setOpen(row.id);
                    }}
                  >
                    <Table.Cell px={3} data-row-select="">
                      <Checkbox
                        aria-label={`Select record ${row.id}`}
                        checked={selected.has(row.id)}
                        onCheckedChange={(event) => toggle(row.id, event.checked === true)}
                      />
                    </Table.Cell>

                    {fields.map((field) => (
                      <Table.Cell key={field.key} maxW="18rem">
                        <CellValue
                          field={field}
                          value={row.fields[field.key] ?? null}
                          people={people}
                        />
                      </Table.Cell>
                    ))}

                    <Table.Cell />
                  </Table.Row>
                ))
              )}
            </Table.Body>
          </Table.Root>
        </Table.ScrollArea>
        <ScrollFade visible={hasMore} inset={scrollbarWidth} />
      </Box>

      <Flex align="center" justify="space-between" gap={4} wrap="wrap" flexShrink={0} px={4} py={2}>
        <Flex align="center" gap={2} minH="2rem">
          {selected.size > 0 ? (
            <>
              <Text fontSize="sm" color="fg.muted">
                {selected.size} selected
              </Text>
              {/*
                Delete is the only action offered because it is the only bulk action the
                backend has — and even it is a loop of single deletes, not one call.
              */}
              <Button
                size="xs"
                variant="outline"
                colorPalette="red"
                loading={pending}
                onClick={deleteSelected}
              >
                <LuTrash2 /> Delete
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setSelected(new Set())}>
                Clear
              </Button>
            </>
          ) : null}
        </Flex>

        <Flex align="center" gap={2}>
          <Button
            size="xs"
            variant="outline"
            disabled={view.cursors.length === 0}
            onClick={() => router.push(`${basePath}${toSearchParams(previousPage(view))}`)}
          >
            Previous
          </Button>
          {/*
            A page number, not a page picker. Pagination is keyset: the API returns a
            cursor and whether more exist, and never counts the table, so there is no
            last page to number towards and no way to jump to page 7.
          */}
          <Text fontSize="sm" color="fg.muted">
            Page {pageNumber(view)}
          </Text>
          <Button
            size="xs"
            variant="outline"
            disabled={!page.has_more || !page.next_cursor}
            onClick={() => {
              if (!page.next_cursor) return;
              router.push(`${basePath}${toSearchParams(nextPage(view, page.next_cursor))}`);
            }}
          >
            Next
          </Button>
        </Flex>
      </Flex>

      <RecordDrawer
        record={openRecord}
        fields={fields}
        workspaceKey={workspaceKey}
        collectionKey={collectionKey}
        people={people}
        linkOptions={linkOptions}
        onClose={() => setOpen(null)}
      />
    </>
  );
}
