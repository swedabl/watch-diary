// Minimal JPEG EXIF reader — extracts DateTimeOriginal (and OffsetTimeOriginal
// when present) without any external dependency. No network calls.
//
// Usage: const { dateTimeOriginal, offsetTimeOriginal } = await readExifDateTime(file);
// dateTimeOriginal is a native Date in the photo's local time if an offset tag
// was present, otherwise a Date constructed as if the components were UTC
// (caller should treat it as "wall clock reading" rather than true UTC instant
// unless offsetTimeOriginal is set).

async function readExifDateTime(file) {
  const buf = await file.arrayBuffer();
  const view = new DataView(buf);

  if (view.getUint16(0) !== 0xffd8) {
    throw new Error("Not a JPEG file (no SOI marker) — EXIF unavailable.");
  }

  let offset = 2;
  let app1Offset = null;
  while (offset < view.byteLength - 1) {
    const marker = view.getUint16(offset);
    if (marker === 0xffe1) {
      app1Offset = offset;
      break;
    }
    if ((marker & 0xff00) !== 0xff00) break; // not a valid marker, bail
    const segmentLength = view.getUint16(offset + 2);
    offset += 2 + segmentLength;
  }

  if (app1Offset === null) {
    throw new Error("No EXIF (APP1) segment found in this photo.");
  }

  let p = app1Offset + 4; // skip marker + length
  const exifHeader = String.fromCharCode(
    view.getUint8(p), view.getUint8(p + 1), view.getUint8(p + 2), view.getUint8(p + 3)
  );
  if (exifHeader !== "Exif") {
    throw new Error("APP1 segment is not EXIF.");
  }
  const tiffStart = p + 6;

  const little = view.getUint16(tiffStart) === 0x4949;
  const getU16 = (o) => view.getUint16(o, little);
  const getU32 = (o) => view.getUint32(o, little);

  const ifd0Offset = tiffStart + getU32(tiffStart + 4);

  function readIfd(ifdOffset) {
    const count = getU16(ifdOffset);
    const entries = {};
    for (let i = 0; i < count; i++) {
      const entryOffset = ifdOffset + 2 + i * 12;
      const tag = getU16(entryOffset);
      const type = getU16(entryOffset + 2);
      const numValues = getU32(entryOffset + 4);
      const valueOffset = entryOffset + 8;
      entries[tag] = { type, numValues, valueOffset };
    }
    return { entries, nextIfdOffset: ifdOffset + 2 + count * 12 };
  }

  function readAscii(entry) {
    const len = entry.numValues;
    let start;
    if (len <= 4) {
      start = entry.valueOffset;
    } else {
      start = tiffStart + getU32(entry.valueOffset);
    }
    let s = "";
    for (let i = 0; i < len; i++) {
      const c = view.getUint8(start + i);
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    return s;
  }

  const { entries: ifd0 } = readIfd(ifd0Offset);
  const exifIfdTag = ifd0[0x8769];
  if (!exifIfdTag) {
    throw new Error("No Exif SubIFD — photo has no capture timestamp.");
  }
  const exifIfdOffset = tiffStart + getU32(exifIfdTag.valueOffset);
  const { entries: exifIfd } = readIfd(exifIfdOffset);

  const dtoEntry = exifIfd[0x9003]; // DateTimeOriginal
  if (!dtoEntry) {
    throw new Error("Photo has no DateTimeOriginal EXIF tag.");
  }
  const dtoRaw = readAscii(dtoEntry); // "YYYY:MM:DD HH:MM:SS"

  let offsetStr = null;
  const offsetEntry = exifIfd[0x9011]; // OffsetTimeOriginal
  if (offsetEntry) {
    offsetStr = readAscii(offsetEntry); // "+HH:MM" or "-HH:MM"
  }

  const m = dtoRaw.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  if (!m) {
    throw new Error(`Unrecognized DateTimeOriginal format: ${dtoRaw}`);
  }
  const [, y, mo, d, h, mi, s] = m.map(Number);

  const isoLocal = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}T` +
    `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  const isoWithOffset = offsetStr ? `${isoLocal}${offsetStr}` : null;

  return {
    raw: dtoRaw,
    isoLocal,
    offset: offsetStr, // e.g. "+01:00", or null if camera didn't write it
    // Full ISO instant when we know the offset; otherwise null (ambiguous).
    isoWithOffset,
    // Reference time converted to Europe/Stockholm (CET/CEST), which is what
    // we actually want to compare the watch against regardless of where the
    // photo was taken or what timezone the phone itself is set to.
    stockholm: toStockholm(isoLocal, offsetStr),
  };
}

// Produces a plain-text diagnostic dump (file type/size, first bytes, JPEG
// marker scan) so a failure can be reported here as copy-paste text instead
// of having to share the actual photo (which may have metadata stripped by
// whatever channel carries it).
async function diagnoseFile(file) {
  const lines = [];
  lines.push(`name: ${file.name}`);
  lines.push(`type: ${file.type || "(none)"}`);
  lines.push(`size: ${file.size} bytes`);

  const buf = await file.arrayBuffer();
  const view = new DataView(buf);
  const headBytes = [];
  for (let i = 0; i < Math.min(16, view.byteLength); i++) {
    headBytes.push(view.getUint8(i).toString(16).padStart(2, "0"));
  }
  lines.push(`first16: ${headBytes.join(" ")}`);

  if (view.byteLength < 2 || view.getUint16(0) !== 0xffd8) {
    lines.push("verdict: NOT a JPEG (no FFD8 SOI marker) — likely HEIC/other format.");
    return lines.join("\n");
  }
  lines.push("verdict: is a JPEG (FFD8 SOI present)");

  let offset = 2;
  const markers = [];
  let app1Info = null;
  while (offset < view.byteLength - 1) {
    const marker = view.getUint16(offset);
    if ((marker & 0xff00) !== 0xff00) {
      markers.push(`stop@${offset}: not a marker (0x${marker.toString(16)})`);
      break;
    }
    if (marker === 0xffd8 || marker === 0xffd9 || (marker >= 0xffd0 && marker <= 0xffd7)) {
      markers.push(`0x${marker.toString(16)}@${offset} (no length)`);
      offset += 2;
      continue;
    }
    if (marker === 0xffda) {
      markers.push(`0x${marker.toString(16)}@${offset} SOS - stop scan`);
      break;
    }
    const segLen = view.getUint16(offset + 2);
    markers.push(`0x${marker.toString(16)}@${offset} len=${segLen}`);
    if (marker === 0xffe1 && app1Info === null) {
      const headerBytes = [];
      for (let i = 0; i < 6 && offset + 4 + i < view.byteLength; i++) {
        headerBytes.push(view.getUint8(offset + 4 + i).toString(16).padStart(2, "0"));
      }
      const headerAscii = headerBytes
        .map((h) => {
          const n = parseInt(h, 16);
          return n >= 32 && n < 127 ? String.fromCharCode(n) : ".";
        })
        .join("");
      app1Info = `APP1 found @${offset}, len=${segLen}, header bytes=${headerBytes.join(" ")} ("${headerAscii}")`;
    }
    offset += 2 + segLen;
    if (markers.length > 25) {
      markers.push("... (truncated)");
      break;
    }
  }
  lines.push(`markers: ${markers.join(", ")}`);
  lines.push(app1Info ? app1Info : "APP1 (EXIF) segment: NOT FOUND");
  return lines.join("\n");
}

// Converts a captured photo timestamp to Europe/Stockholm wall-clock time.
// If we know the camera's offset tag, we have the true UTC instant and can
// convert it exactly (Intl handles CET/CEST DST transitions automatically).
// Without an offset tag, we can't know the true instant, so we fall back to
// treating the reading as if it were already Stockholm time (reasonable
// default since the watch and phone normally live in the same place) and
// flag it as approximate.
function toStockholm(isoLocal, offsetStr) {
  if (!offsetStr) {
    const [datePart, timePart] = isoLocal.split("T");
    return { date: datePart, time: timePart, exact: false };
  }
  const instant = new Date(`${isoLocal}${offsetStr}`);
  return { ...formatInStockholm(instant), exact: true };
}

// Shared formatter: given a real JS Date (a true instant), renders it as
// Europe/Stockholm wall-clock date/time, handling CET/CEST automatically.
function formatInStockholm(date) {
  const dtf = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Stockholm",
    hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const parts = dtf.formatToParts(date).reduce((acc, p) => {
    acc[p.type] = p.value;
    return acc;
  }, {});
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
  };
}

// Fallback used when a photo has no usable EXIF capture timestamp at all
// (e.g. iOS strips it from inline web-camera captures). Uses "now" — the
// moment the photo was loaded into the page, which in practice is seconds
// after the shutter press since the user checks the result immediately.
function currentStockholmFallback() {
  const now = new Date();
  return {
    ...formatInStockholm(now),
    exact: false,
    isoWithOffset: now.toISOString(),
  };
}
