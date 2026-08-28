'use client';

import { useRef, useState, useTransition } from 'react';
import {
  Box,
  Button,
  Code,
  Flex,
  Icon,
  Stack,
  Table,
  Text,
} from '@chakra-ui/react';
import { LuDownload, LuUpload } from 'react-icons/lu';
import {
  DialogBackdrop,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogRoot,
  DialogTitle,
} from '@/components/ui/dialog';
import { FormAlert } from '@/components/form-alert';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '@/components/ui/menu';
import type { ImportPreviewView } from '@/lib/server/api';
import { previewImportAction, runImportAction } from './transfer-actions';

/**
 * Import and export for one table.
 *
 * ## Export is a plain link, not a fetch
 *
 * The API sets `content-disposition: attachment`, so an `<a href>` downloads it with the
 * browser's own machinery: a progress indicator, a Downloads entry, resume on a flaky
 * connection. Fetching it into memory and creating a blob URL would give up all three to
 * gain nothing, and would hold a whole export in the tab.
 *
 * That means the request carries the session cookie rather than a bearer token — which
 * works because the browser is talking to the Next.js server, which attaches the token
 * on the far side, exactly as every other call in this app does.
 *
 * ## Import previews first
 *
 * The file is read in the browser and posted as text, and the first call writes nothing.
 * Discovering on row 812 that a date column is unparseable — after 811 records exist —
 * is the failure this shape exists to avoid.
 */
export function TransferMenu({
  workspaceKey,
  collectionKey,
}: {
  workspaceKey: string;
  collectionKey: string;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [csv, setCsv] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportPreviewView | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const exportBase = `/api/export/${encodeURIComponent(workspaceKey)}/${encodeURIComponent(collectionKey)}`;

  function onFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    if (!file) return;

    setError(null);
    setMessage(null);
    setPreview(null);
    setFileName(file.name);

    void file.text().then((text) => {
      setCsv(text);
      setOpen(true);
      startTransition(() => {
        void previewImportAction(workspaceKey, collectionKey, text).then((result) => {
          if ('error' in result) setError(result.error);
          else setPreview(result.preview);
        });
      });
    });

    // Reset, so choosing the same file twice fires `change` the second time.
    event.currentTarget.value = '';
  }

  function commit() {
    if (!csv) return;
    setError(null);
    startTransition(() => {
      void runImportAction(workspaceKey, collectionKey, csv).then((result) => {
        if ('error' in result) {
          setError(result.error);
          return;
        }
        setPreview(null);
        setCsv(null);
        setMessage(
          result.failed === 0
            ? `Imported ${String(result.created)} records.`
            : `Imported ${String(result.created)} records. ${String(result.failed)} rows could not be created — most often a value that had to be unique was taken between the preview and now.`,
        );
      });
    });
  }

  const blocking = preview?.problems.length ?? 0;

  return (
    <>
      <MenuRoot>
        <MenuTrigger asChild>
          <Button size="sm" variant="outline">
            <Icon as={LuDownload} boxSize={4} /> Import / export
          </Button>
        </MenuTrigger>
        <MenuContent minW="14rem">
          <MenuItem value="export-csv" asChild>
            <a href={`${exportBase}?format=csv`} download>
              <Icon as={LuDownload} boxSize={4} /> Export as CSV
            </a>
          </MenuItem>
          <MenuItem value="export-json" asChild>
            <a href={`${exportBase}?format=json`} download>
              <Icon as={LuDownload} boxSize={4} /> Export as JSON
            </a>
          </MenuItem>
          <MenuItem value="import" onSelect={() => fileInput.current?.click()}>
            <Icon as={LuUpload} boxSize={4} /> Import from CSV
          </MenuItem>
        </MenuContent>
      </MenuRoot>

      <input
        ref={fileInput}
        type="file"
        accept=".csv,text/csv"
        hidden
        onChange={onFile}
      />

      <DialogRoot open={open} onOpenChange={(event) => setOpen(event.open)} size="lg">
        <DialogBackdrop />
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Import {fileName ?? 'CSV'}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <Stack gap={4} pb={4}>
              {error ? <FormAlert>{error}</FormAlert> : null}
              {message ? <FormAlert status="success">{message}</FormAlert> : null}

              {preview ? (
                <>
                  <Text fontSize="sm" color="fg.muted">
                    {preview.row_count} rows. Columns are matched to fields by name — a column
                    that matches nothing is ignored rather than rejected.
                  </Text>

                  <Table.Root size="sm">
                    <Table.Header>
                      <Table.Row>
                        <Table.ColumnHeader>Column in your file</Table.ColumnHeader>
                        <Table.ColumnHeader>Field</Table.ColumnHeader>
                      </Table.Row>
                    </Table.Header>
                    <Table.Body>
                      {preview.columns.map((column) => (
                        <Table.Row key={column.header}>
                          <Table.Cell>
                            <Code fontSize="xs">{column.header}</Code>
                          </Table.Cell>
                          <Table.Cell>
                            {column.field_key ? (
                              <Code fontSize="xs">{column.field_key}</Code>
                            ) : (
                              <Text fontSize="xs" color="fg.muted">
                                Ignored
                              </Text>
                            )}
                          </Table.Cell>
                        </Table.Row>
                      ))}
                    </Table.Body>
                  </Table.Root>

                  {blocking > 0 ? (
                    <Stack gap={2}>
                      <FormAlert>
                        {blocking} problem{blocking === 1 ? '' : 's'} to fix before this can be
                        imported. Nothing has been written.
                      </FormAlert>
                      <Box maxH="12rem" overflowY="auto">
                        <Stack gap={1}>
                          {preview.problems.slice(0, 30).map((problem, index) => (
                            <Text key={index} fontSize="xs" color="fg.muted">
                              {/* Row numbers count the header as row 1, matching a spreadsheet. */}
                              Row {problem.row}
                              {problem.column ? `, ${problem.column}` : ''}: {problem.message}
                            </Text>
                          ))}
                        </Stack>
                      </Box>
                    </Stack>
                  ) : null}

                  <Flex gap={2}>
                    <Button size="sm" onClick={commit} loading={pending} disabled={blocking > 0}>
                      Import {preview.row_count} rows
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
                      Cancel
                    </Button>
                  </Flex>
                </>
              ) : pending ? (
                <Text fontSize="sm" color="fg.muted">
                  Checking the file…
                </Text>
              ) : null}
            </Stack>
          </DialogBody>
        </DialogContent>
      </DialogRoot>
    </>
  );
}
