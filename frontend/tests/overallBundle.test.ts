import { describe, expect, it } from 'vitest';
import {
  classifyOverallFile,
  isDuplicateOverallFile,
  OVERALL_UPLOAD_RULES,
  reorderListItems,
  validateOverallFilesAddition,
} from '../src/lib/fileCheck';

function makeFile(name: string, sizeBytes: number): File {
  const safeSize = Math.max(0, sizeBytes);
  return {
    name,
    size: safeSize,
    type: '',
  } as unknown as File;
}

describe('Overall multi-file bundle validation', () => {
  it('classifies allowed images and documents and rejects others', () => {
    expect(classifyOverallFile({ name: 'photo.PNG' })).toBe('image');
    expect(classifyOverallFile({ name: 'scan.webp' })).toBe('image');
    expect(classifyOverallFile({ name: 'report.pdf' })).toBe('document');
    expect(classifyOverallFile({ name: 'sheet.xlsx' })).toBe('document');
    expect(classifyOverallFile({ name: 'vector.svg' })).toBeNull();
    expect(classifyOverallFile({ name: 'notes.txt' })).toBeNull();
    expect(classifyOverallFile({ name: 'movie.mp4' })).toBeNull();
  });

  it('detects duplicate files by name and size', () => {
    expect(isDuplicateOverallFile({ name: 'Doc.PDF', size: 120 }, { name: 'doc.pdf', size: 120 })).toBe(true);
    expect(isDuplicateOverallFile({ name: 'Doc.PDF', size: 120 }, { name: 'doc.pdf', size: 121 })).toBe(false);
  });

  it('accepts mixed files up to 5 and rejects the 6th, duplicates, wrong types, and > 25 MB total', () => {
    const first = validateOverallFilesAddition([], [
      makeFile('a.png', 1024),
      makeFile('b.pdf', 2048),
      makeFile('c.docx', 3072),
    ]);
    expect(first.accepted.length).toBe(3);
    expect(first.errors.length).toBe(0);

    // Adding 2 more + 1 extra (6th) + duplicate + wrong type
    const next = validateOverallFilesAddition(
      first.accepted.map((x) => ({ name: x.file.name, size: x.file.size })),
      [
        makeFile('a.png', 1024), // duplicate
        makeFile('bad.exe', 500), // wrong type
        makeFile('d.jpg', 1024), // #4 accepted
        makeFile('e.xlsx', 1024), // #5 accepted
        makeFile('f.pdf', 1024), // #6 rejected
      ]
    );
    expect(next.accepted.length).toBe(2);
    expect(next.errors.length).toBe(3);

    // Total size cap (25 MB)
    const overTotal = validateOverallFilesAddition(
      [{ name: 'big1.pdf', size: 20 * 1024 * 1024 }],
      [makeFile('big2.pdf', OVERALL_UPLOAD_RULES.maxTotalBytes - 19 * 1024 * 1024)]
    );
    expect(overTotal.accepted.length).toBe(0);
    expect(overTotal.errors[0]).toContain('25 MB');
  });

  it('reorders queued files cleanly', () => {
    expect(reorderListItems(['a', 'b', 'c', 'd'], 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(reorderListItems(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(reorderListItems(['a', 'b'], 1, 1)).toEqual(['a', 'b']);
  });
});
