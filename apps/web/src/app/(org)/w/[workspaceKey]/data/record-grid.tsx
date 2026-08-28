'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Box, Flex, Icon, Stack, Table, Text } from '@chakra-ui/react';
import { LuArrowDown, LuArrowUp, LuMaximize2, LuTrash2, LuTriangleAlert } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { ScrollFade, useHorizontalOverflow } from '@/components/scroll-fade';
import { ToolbarButton } from '@/components/ui/toolbar-button';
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
import { FieldIcon } from './field-icon';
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
  /** Set when the requested filters could not be applied and the table is unfiltered. */
  queryError?: string;
}

/**
 * The table: header, rows, selection, pagination and the selected-row actions.
 *
 * A Client Component because selection and the drawer are local interaction state. The
 * data is handed down from the server component that fetched it; nothing here fetches,
 * and sorting and paging are navigations rather than refetches.
 *
 * ## Density is the design
 *
 * Rows are tight, the type of each column is shown in its header, and values render as
 * what they *are* — a coloured pill for a select, initials for a person, a box for a
 * checkbox, chips for links. The point is that somebody should be able to read the shape
 * of an operations table without reading every cell, which a page of uniform grey text
 * does not allow.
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
  queryError,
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
      {/*
        A filter the API refused. Not an error page: the table below is the *unfiltered*
        one, so this says what happened and what is being shown instead. The commonest
        cause is a saved link naming a field somebody has since deleted.
      */}
      {queryError ? (
        <Flex
          align="center"
          gap={2}
          flexShrink={0}
          px={4}
          py={2}
          bg="bg.subtle"
          borderBottomWidth="1px"
          borderColor="border"
          color="fg.muted"
          fontSize="sm"
        >
          <Icon asChild boxSize={4} color="status.warning">
            <LuTriangleAlert />
          </Icon>
          <Text>These filters could not be applied ({queryError}). Showing every record.</Text>
        </Flex>
      ) : null}

      {result.error || result.deleted ? (
        <Box flexShrink={0} px={4} pt={2}>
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
        `flex="1" minH={0}` is what makes the rows scroll instead of the surface: without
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
          /* Only the *populated* table stretches. Empty, it shrinks to its header row so
             the "no records" panel below can centre itself in the visible area rather
             than in the table's full scroll width. */
          flex={rows.length === 0 ? '0 0 auto' : '1'}
          minH={0}
          borderBottomWidth="1px"
          borderColor="border"
          css={{ '--table-header-height': `${headerHeight}px` }}
        >
          <Table.Root size="sm" stickyHeader>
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
                    <Table.ColumnHeader
                      key={field.key}
                      whiteSpace="nowrap"
                      fontSize="xs"
                      fontWeight="semibold"
                      color="fg.muted"
                    >
                      <Flex
                        align="center"
                        gap={1.5}
                        cursor={sortable ? 'pointer' : 'default'}
                        onClick={() => {
                          if (!sortable) return;
                          router.push(`${basePath}${toSearchParams(withSort(view, field.key))}`);
                        }}
                        title={sortable ? undefined : `${field.name} cannot be sorted on its type`}
                        _hover={sortable ? { color: 'fg' } : undefined}
                      >
                        <FieldIcon type={field.type} />
                        {field.name}
                        {field.required ? (
                          <Text as="span" color="fg.error" aria-label="required">
                            *
                          </Text>
                        ) : null}
                        {sorted ? (
                          <Icon asChild boxSize={3} color="brand.primary">
                            {view.sort?.direction === 'asc' ? <LuArrowUp /> : <LuArrowDown />}
                          </Icon>
                        ) : null}
                      </Flex>
                    </Table.ColumnHeader>
                  );
                })}

                {/*
                  Holds the per-row action. Pinned to the right edge, because this table
                  is fifteen columns wide and a trailing column would otherwise sit past
                  the horizontal scroll — an affordance you have to go looking for is not
                  one. Opaque, or the cells being scrolled show through it.
                */}
                <Table.ColumnHeader
                  width="3rem"
                  position="sticky"
                  right={0}
                  zIndex={2}
                  bg="bg.subtle"
                  borderLeftWidth="1px"
                  borderColor="border"
                />
              </Table.Row>
            </Table.Header>

            {rows.length > 0 ? (
              <Table.Body>
                {rows.map((row) => {
                  const isSelected = selected.has(row.id);
                  return (
                    <Table.Row
                      key={row.id}
                      bg={isSelected ? 'bg.selected' : undefined}
                      cursor="pointer"
                      /* `& > td` rather than the row: a hover background on a `<tr>` is
                         painted under the cells' own backgrounds in some engines, so the
                         sticky header's recess would show through. */
                      css={{
                        '&:hover > td': {
                          background: isSelected ? undefined : 'var(--chakra-colors-bg-subtle)',
                        },
                        '&:hover [data-row-action]': { opacity: 1 },
                      }}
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
                          checked={isSelected}
                          onCheckedChange={(event) => toggle(row.id, event.checked === true)}
                        />
                      </Table.Cell>

                      {fields.map((field) => (
                        /* `overflow="hidden"` is the other half of the truncation —
                           `maxWidth` alone only limits the box, not what spills out of
                           it. See the note in `cell-value.tsx`. */
                        <Table.Cell key={field.key} maxW="18rem" overflow="hidden">
                          <CellValue
                            field={field}
                            value={row.fields[field.key] ?? null}
                            people={people}
                          />
                        </Table.Cell>
                      ))}

                      <Table.Cell
                        px={2}
                        data-row-select=""
                        position="sticky"
                        right={0}
                        zIndex={1}
                        /* Matches whatever the row is painting, so the pinned cell does
                           not read as a hole. The `&:hover > td` rule above covers the
                           hover case for this cell too. */
                        bg={isSelected ? 'bg.selected' : 'bg.panel'}
                        borderLeftWidth="1px"
                        borderColor="border"
                      >
                        {/*
                          Hover-revealed rather than always on. The whole row already opens
                          the record, so this is an affordance for that — a visible button
                          on all fifty rows would be fifty invitations to do what clicking
                          anywhere already does. `opacity`, not conditional rendering, so
                          the column does not change width as the pointer moves.
                        */}
                        <ToolbarButton
                          type="button"
                          data-row-action=""
                          opacity={0}
                          _focusVisible={{ opacity: 1 }}
                          aria-label={`Open record ${row.id}`}
                          onClick={() => setOpen(row.id)}
                        >
                          <Icon asChild boxSize={3.5}>
                            <LuMaximize2 />
                          </Icon>
                        </ToolbarButton>
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            ) : null}
          </Table.Root>
        </Table.ScrollArea>

        {/*
          Outside the table on purpose. Inside, it lived in a `colSpan` cell and was
          therefore centred on the table's *scroll* width — with fifteen columns that put
          the sentence off the right of the screen, where the person it was written for
          could not read it.
        */}
        {rows.length === 0 ? (
          <Flex flex="1" minH={0} align="center" justify="center" p={8}>
            <Stack align="center" textAlign="center" gap={1} maxW="sm">
              <Text fontSize="sm" fontWeight="medium">
                {view.filters.length > 0 ? 'No matching records' : 'No records yet'}
              </Text>
              <Text fontSize="sm" color="fg.muted">
                {view.filters.length > 0
                  ? 'Nothing in this table matches the current filters. Change them from the toolbar, or reset the view.'
                  : 'Add the first one with New record, above.'}
              </Text>
            </Stack>
          </Flex>
        ) : null}

        <ScrollFade visible={hasMore} inset={scrollbarWidth} />
      </Box>

      <Flex
        align="center"
        justify="space-between"
        gap={4}
        wrap="wrap"
        flexShrink={0}
        px={4}
        py={2}
        bg="bg.panel"
      >
        <Flex align="center" gap={2} minH="1.75rem">
          {selected.size > 0 ? (
            <>
              <Text fontSize="sm" color="fg.muted">
                {selected.size} selected
              </Text>
              {/*
                Delete is the only action offered because it is the only bulk action the
                backend has — and even it is a loop of single deletes, not one call.
              */}
              <ToolbarButton
                type="button"
                emphasis="outline"
                colorPalette="red"
                color="status.error"
                disabled={pending}
                onClick={deleteSelected}
              >
                <Icon asChild boxSize={3.5}>
                  <LuTrash2 />
                </Icon>
                Delete
              </ToolbarButton>
              <ToolbarButton type="button" onClick={() => setSelected(new Set())}>
                Clear
              </ToolbarButton>
            </>
          ) : (
            <Text fontSize="xs" color="fg.subtle">
              {rows.length} record{rows.length === 1 ? '' : 's'} on this page
            </Text>
          )}
        </Flex>

        <Flex align="center" gap={2}>
          <ToolbarButton
            type="button"
            emphasis="outline"
            disabled={view.cursors.length === 0}
            onClick={() => router.push(`${basePath}${toSearchParams(previousPage(view))}`)}
          >
            Previous
          </ToolbarButton>
          {/*
            A page number, not a page picker. Pagination is keyset: the API returns a
            cursor and whether more exist, and never counts the table, so there is no
            last page to number towards and no way to jump to page 7.
          */}
          <Text fontSize="sm" color="fg.muted">
            Page {pageNumber(view)}
          </Text>
          <ToolbarButton
            type="button"
            emphasis="outline"
            disabled={!page.has_more || !page.next_cursor}
            onClick={() => {
              if (!page.next_cursor) return;
              router.push(`${basePath}${toSearchParams(nextPage(view, page.next_cursor))}`);
            }}
          >
            Next
          </ToolbarButton>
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
