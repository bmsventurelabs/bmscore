'use client';

import { Icon } from '@chakra-ui/react';
import {
  LuAlignLeft,
  LuCalendar,
  LuCalendarClock,
  LuChevronDown,
  LuHash,
  LuLink,
  LuPaperclip,
  LuSquareCheck,
  LuType,
  LuUser,
} from 'react-icons/lu';
import type { FieldType } from '@/lib/server/api';

/**
 * The glyph for a field's type, shown in its column header.
 *
 * Worth the pixels because a column header otherwise says only what the field is
 * *called*, and what you need to know before filtering or sorting it is what it *is* —
 * whether "Priority" is a select you can pick from or free text you have to match, and
 * whether "Due" is a calendar date or an instant. That distinction is not decorative
 * here: `fields.ts` narrows the operators and the sortability by exactly this type, so
 * the icon is a preview of which controls the field will offer.
 */
const ICONS: Record<FieldType, typeof LuType> = {
  text: LuType,
  long_text: LuAlignLeft,
  number: LuHash,
  boolean: LuSquareCheck,
  date: LuCalendar,
  datetime: LuCalendarClock,
  single_select: LuChevronDown,
  relationship: LuLink,
  user: LuUser,
  file: LuPaperclip,
};

export function FieldIcon({ type }: { type: FieldType }) {
  return <Icon as={ICONS[type]} boxSize={3.5} color="fg.subtle" flexShrink={0} aria-hidden />;
}
