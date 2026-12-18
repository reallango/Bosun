#!/usr/bin/env node
/*
 * A small stateful stand-in for `virsh` and `qemu-img`, used by the VM widget tests. It behaves like libvirt 12.2 on
 * an Unraid host with UEFI VMs: an external memory snapshot makes `<disk>.<epoch>` overlays, a revert of an external
 * memory snapshot rewrites the snapshot's own XML (multi-line `<disk>` elements) and gives a `snapshot='no'` cdrom an
 * `<iso>.<epoch>` overlay next to the ISO, a `change-media --live` fails while the guest holds the tray, and a
 * `snapshot-create --redefine` refuses a document with an unbalanced tag or an external disk with no source.
 *
 * State lives in the JSON file named by VM_FAKE_STATE. Files are real files in the world named by VM_FAKE_WORLD, so
 * `stat`, `test -e` and hard links behave as they do on a host.
 */
'use strict';
/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require('fs');
const path = require('path');

const STATE = process.env.VM_FAKE_STATE;
const WORLD = process.env.VM_FAKE_WORLD;

function read() {
  return JSON.parse(fs.readFileSync(STATE, 'utf8'));
}
function write(s) {
  fs.writeFileSync(STATE, JSON.stringify(s, null, 2));
}
function touch(s, p, format, backing) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  if (!fs.existsSync(p)) fs.writeFileSync(p, '');
  s.files[p] = { format: format || 'qcow2', backing: backing || null };
}
function fmtOf(s, p) {
  return (s.files[p] && s.files[p].format) || (fs.existsSync(p) ? 'raw' : null);
}
function backingOf(s, p) {
  return (s.files[p] && s.files[p].backing) || null;
}
function chainOf(s, p) {
  const out = [];
  const seen = new Set();
  let cur = p;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    out.push(cur);
    cur = backingOf(s, cur);
  }
  return out;
}
function baseOf(s, p) {
  const chain = chainOf(s, p);
  return chain[chain.length - 1];
}
function xmlAttr(xml, tag, attr) {
  const re = new RegExp('<' + tag + '\\b[^>]*\\b' + attr + "=['\"]([^'\"]*)['\"]");
  const m = xml.match(re);
  return m ? m[1] : '';
}
function tagText(xml, tag) {
  const m = xml.match(new RegExp('<' + tag + '\\b[^>]*>([^<]*)</' + tag + '>'));
  return m ? m[1] : '';
}
function esc(v) {
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&apos;');
}
function diskXml(d, indent) {
  const pad = ' '.repeat(indent);
  const lines = [pad + "<disk type='file' device='" + d.device + "'>"];
  lines.push(pad + "  <driver name='qemu' type='" + (d.format || (d.device === 'cdrom' ? 'raw' : 'qcow2')) + "'/>");
  if (d.source) {
    lines.push(pad + "  <source file='" + esc(d.source) + "'/>");
    if (d.backing) {
      lines.push(pad + "  <backingStore type='file'>");
      lines.push(pad + "    <format type='qcow2'/>");
      lines.push(pad + "    <source file='" + esc(d.backing) + "'/>");
      lines.push(pad + '    <backingStore/>');
      lines.push(pad + '  </backingStore>');
    }
  }
  lines.push(pad + "  <target dev='" + d.target + "' bus='" + (d.device === 'cdrom' ? 'sata' : 'virtio') + "'/>");
  if (d.device === 'cdrom') lines.push(pad + '  <readonly/>');
  lines.push(pad + '</disk>');
  return lines.join('\n');
}
function domainXml(s, def, live) {
  const lines = [];
  lines.push("<domain type='kvm'" + (live ? " id='7'" : '') + '>');
  lines.push('  <name>' + esc(s.name) + '</name>');
  lines.push('  <uuid>' + s.uuid + '</uuid>');
  lines.push("  <memory unit='KiB'>524288</memory>");
  lines.push('  <os>');
  lines.push("    <type arch='x86_64' machine='pc-q35-10.2'>hvm</type>");
  lines.push("    <loader readonly='yes' type='pflash' format='raw'>" + esc(def.loader) + '</loader>');
  lines.push("    <nvram template='" + esc(def.loader) + "' templateFormat='raw' format='raw'>" + esc(def.nvram) + '</nvram>');
  lines.push('  </os>');
  lines.push('  <devices>');
  for (const d of def.disks) lines.push(diskXml(d, 4));
  lines.push('  </devices>');
  lines.push('</domain>');
  return lines.join('\n') + '\n';
}
function parseDomain(xml, s) {
  const def = { disks: [], nvram: tagText(xml, 'nvram'), loader: tagText(xml, 'loader') };
  const re = /<disk\b[\s\S]*?<\/disk>/g;
  let m;
  while ((m = re.exec(xml))) {
    const block = m[0];
    const target = xmlAttr(block, 'target', 'dev');
    const device = xmlAttr(block, 'disk', 'device') || 'disk';
    const src = block.match(/<source\b[^>]*\bfile=['"]([^'"]*)['"]/);
    const fmt = block.match(/<driver\b[^>]*\btype=['"]([^'"]*)['"]/);
    def.disks.push({
      target,
      device,
      source: src ? src[1] : '',
      format: fmt ? fmt[1] : 'qcow2',
      backing: null,
    });
  }
  for (const d of def.disks) {
    if (!d.source) continue;
    d.format = fmtOf(s, d.source) || d.format;
    d.backing = backingOf(s, d.source);
  }
  return def;
}
function snapshotXml(s, name, desc, parent, live, inactive, overlays, memory, snapState) {
  const lines = ['<domainsnapshot>'];
  lines.push('  <name>' + esc(name) + '</name>');
  lines.push('  <description>' + esc(desc) + '</description>');
  lines.push('  <state>' + snapState + '</state>');
  if (parent) {
    lines.push('  <parent>');
    lines.push('    <name>' + esc(parent) + '</name>');
    lines.push('  </parent>');
  }
  lines.push('  <creationTime>' + (1700000000 + (s.clock || 0)) + '</creationTime>');
  if (memory) lines.push("  <memory snapshot='external' file='" + esc(memory) + "'/>");
  lines.push('  <disks>');
  for (const d of live.disks) {
    if (d.device === 'disk') {
      lines.push("    <disk name='" + d.target + "' snapshot='external' type='file'>");
      lines.push("      <driver type='" + (d.format || 'qcow2') + "'/>");
      lines.push("      <source file='" + esc(overlays[d.target]) + "'/>");
      lines.push('    </disk>');
    } else {
      lines.push("    <disk name='" + d.target + "' snapshot='no'/>");
    }
  }
  lines.push('  </disks>');
  lines.push(domainXml(s, live, false).replace(/\n$/, ''));
  lines.push(domainXml(s, inactive, false).replace(/^<domain/, '<inactiveDomain').replace(/<\/domain>\n?$/, '</inactiveDomain>\n').replace(/\n$/, ''));
  lines.push('  <cookie>');
  lines.push("    <cpu mode='host-passthrough' check='none'/>");
  lines.push('  </cookie>');
  lines.push('</domainsnapshot>');
  return lines.join('\n') + '\n';
}
function snapshotParts(xml) {
  const disks = {};
  const diskRe = /<disk\b[^>]*\bname=['"]([^'"]*)['"][^>]*>([\s\S]*?)<\/disk>/g;
  let m;
  while ((m = diskRe.exec(xml))) {
    const src = m[2].match(/<source\b[^>]*\bfile=['"]([^'"]*)['"]/);
    if (src) disks[m[1]] = src[1];
  }
  const memory = (xml.match(/<memory\b[^>]*\bfile=['"]([^'"]*)['"]/) || [])[1] || '';
  const state = tagText(xml, 'state') || 'shut off';
  const parent = (xml.match(/<parent>\s*<name>([^<]*)<\/name>/) || [])[1] || '';
  const domainXmlText = (xml.match(/<domain\b[\s\S]*?<\/domain>/) || [''])[0];
  const inactiveXmlText = (xml.match(/<inactiveDomain\b[\s\S]*?<\/inactiveDomain>/) || [''])[0];
  return { disks, memory, state, parent, domainXml: domainXmlText, inactiveXml: inactiveXmlText };
}
function rewriteSnapshotDisk(xml, target, newSource) {
  const re = new RegExp('(<disk\\b[^>]*\\bname=[\'"]' + target + '[\'"][^>]*>[\\s\\S]*?<source\\b[^>]*\\bfile=[\'"])[^\'"]*([\'"])');
  return xml.replace(re, '$1' + newSource + '$2');
}
// Rewrite a disk source inside the snapshot's embedded <domain> (not <inactiveDomain>), the saved live definition.
function rewriteDomainSource(xml, target, newSource) {
  const m = xml.match(/<domain\b[\s\S]*?<\/domain>/);
  if (!m) return xml;
  const block = m[0].replace(/<disk\b[\s\S]*?<\/disk>/g, disk => {
    const t = disk.match(/<target\b[^>]*\bdev=['"]([^'"]*)['"]/);
    if (!t || t[1] !== target) return disk;
    return disk.replace(/(<source\b[^>]*\bfile=['"])[^'"]*(['"])/, '$1' + newSource + '$2');
  });
  return xml.replace(m[0], block);
}
function wellFormed(xml) {
  const stack = [];
  const re = /<\/?([A-Za-z][\w.-]*)(?:\s[^>]*)?>/g;
  let m;
  while ((m = re.exec(xml))) {
    const tag = m[0];
    const name = m[1];
    if (tag.startsWith('</')) {
      if (stack.pop() !== name) return 'unexpected ' + tag;
    } else if (!tag.endsWith('/>')) {
      stack.push(name);
    }
  }
  return stack.length ? 'unclosed <' + stack[stack.length - 1] + '>' : '';
}
function epoch(s) {
  s.clock = (s.clock || 0) + 1;
  return 1700000000 + s.clock;
}
function defOf(s) {
  return s.domains[s.name];
}
/** A domain by name, UUID or (for the running primary) the numeric id; real virsh accepts all three for most commands. */
function resolve(s, arg) {
  if (!arg) return { name: s.name, d: defOf(s) };
  if (s.domains[arg]) return { name: arg, d: s.domains[arg] };
  for (const [name, d] of Object.entries(s.domains)) {
    if (d.uuid === arg || (name === s.name && arg === s.uuid)) return { name, d };
  }
  if (/^\d+$/.test(arg) && s.state !== 'shut off' && arg === '7') return { name: s.name, d: defOf(s) };
  return null;
}
/** Only what real `virsh domname` accepts: a domain id or UUID, never a name. */
function resolveByIdOrUuid(s, arg) {
  for (const [name, d] of Object.entries(s.domains)) {
    if (d.uuid === arg || (name === s.name && arg === s.uuid)) return { name, d };
  }
  if (/^\d+$/.test(arg) && s.state !== 'shut off' && arg === '7') return { name: s.name, d: defOf(s) };
  return null;
}
function stateOf(s, d) {
  return d.state || s.state;
}
function diskOf(def, target) {
  return def.disks.find(d => d.target === target);
}

function virsh(args) {
  if (args[0] === '-c') args = args.slice(2);
  const cmd = args[0];
  const s = read();
  const d = defOf(s);
  switch (cmd) {
    case '--version':
      console.log('12.2.0');
      return 0;
    case 'list':
      if (args.includes('--name')) {
        for (const name of Object.keys(s.domains)) console.log(name);
      } else {
        console.log(' Id   Name');
        console.log('--------------------');
        console.log(s.state === 'shut off' ? ' -    ' + s.name : ' 7    ' + s.name);
      }
      return 0;
    case 'domname': {
      const t = resolveByIdOrUuid(s, args[1]);
      if (!t) {
        console.error("error: failed to get domain '" + args[1] + "'");
        return 1;
      }
      console.log(t.name);
      return 0;
    }
    case 'domstate': {
      const t = resolve(s, args[1]);
      if (!t) {
        console.error("error: failed to get domain '" + args[1] + "'");
        return 1;
      }
      console.log(stateOf(s, t.d));
      return 0;
    }
    case 'dumpxml': {
      const target = args.slice(1).find(a => !a.startsWith('--')) || '';
      const t = resolve(s, target);
      if (!t) {
        console.error("error: failed to get domain '" + target + "'");
        return 1;
      }
      const dd = t.d;
      const live = !args.includes('--inactive') && stateOf(s, dd) !== 'shut off';
      process.stdout.write(domainXml(s, live ? dd.live : dd.inactive, live));
      return 0;
    }
    case 'define': {
      d.inactive = parseDomain(fs.readFileSync(args[1], 'utf8'), s);
      if (s.state === 'shut off') d.live = JSON.parse(JSON.stringify(d.inactive));
      write(s);
      return 0;
    }
    case 'start': {
      const t = resolve(s, args[1]);
      if (!t) {
        console.error("error: failed to get domain '" + args[1] + "'");
        return 1;
      }
      t.d.state = 'running';
      if (t.name === s.name) s.state = 'running';
      t.d.live = JSON.parse(JSON.stringify(t.d.inactive));
      write(s);
      return 0;
    }
    case 'destroy': {
      const t = resolve(s, args[1]);
      if (!t) {
        console.error("error: failed to get domain '" + args[1] + "'");
        return 1;
      }
      t.d.state = 'shut off';
      if (t.name === s.name) s.state = 'shut off';
      t.d.live = JSON.parse(JSON.stringify(t.d.inactive));
      write(s);
      return 0;
    }
    case 'undefine': {
      const t = resolve(s, args[1]);
      if (!t) {
        console.error("error: failed to get domain '" + args[1] + "'");
        return 1;
      }
      delete s.domains[t.name];
      if (t.name === s.name && Object.keys(s.domains).length) s.name = Object.keys(s.domains)[0];
      write(s);
      return 0;
    }
    case 'domblklist': {
      const target = args.slice(1).find(a => !a.startsWith('--')) || '';
      const t = resolve(s, target);
      if (!t) {
        console.error("error: failed to get domain '" + target + "'");
        return 1;
      }
      const def = args.includes('--inactive') || stateOf(s, t.d) === 'shut off' ? t.d.inactive : t.d.live;
      console.log(' Type   Device   Target   Source');
      console.log('---------------------------------------------------------------');
      for (const disk of def.disks) {
        console.log(' file   ' + disk.device.padEnd(8) + ' ' + disk.target.padEnd(8) + ' ' + (disk.source || '-'));
      }
      return 0;
    }
    case 'snapshot-list': {
      const target = args.slice(1).find(a => !a.startsWith('--')) || '';
      const t = resolve(s, target);
      if (!t) {
        console.error("error: failed to get domain '" + target + "'");
        return 1;
      }
      for (const name of Object.keys(t.d.snapshots)) console.log(name);
      return 0;
    }
    case 'snapshot-current': {
      const target = args.slice(1).find(a => !a.startsWith('--')) || '';
      const t = resolve(s, target);
      if (!t) return 1;
      console.log(t.d.current || '');
      return 0;
    }
    case 'snapshot-dumpxml': {
      const target = args.slice(1).find(a => !a.startsWith('--')) || '';
      const t = resolve(s, target);
      if (!t || !t.d.snapshots[args[2]]) {
        console.error("error: failed to get snapshot '" + args[2] + "'");
        return 1;
      }
      process.stdout.write(t.d.snapshots[args[2]].xml);
      return 0;
    }
    case 'snapshot-info': {
      const target = args.slice(1).find(a => !a.startsWith('--')) || '';
      const t = resolve(s, target);
      if (!t || !t.d.snapshots[args[2]]) return 1;
      const snap = snapshotParts(t.d.snapshots[args[2]].xml);
      console.log('Name:           ' + args[2]);
      console.log('Location:       external');
      console.log('State:          ' + snap.state);
      console.log('Parent:         ' + (snap.parent || '--'));
      console.log('Current:        ' + (t.d.current === args[2] ? 'yes' : 'no'));
      return 0;
    }
    case 'snapshot-create': {
      const xml = fs.readFileSync(args[2], 'utf8');
      if (xml.includes('BOSUN_FAKE_REDEFINE_FAIL')) {
        console.error('error: internal error: cannot redefine this snapshot');
        return 1;
      }
      const bad = wellFormed(xml);
      if (bad) {
        console.error('error: XML document failed to validate against schema: ' + bad);
        return 1;
      }
      const disksBlock = (xml.match(/<disks>[\s\S]*?<\/disks>/) || [''])[0];
      for (const e of disksBlock.match(/<disk\b[^>]*>[\s\S]*?<\/disk>/g) || []) {
        if (!/snapshot=['"]external['"]/.test(e)) continue;
        if (!/<source\b[^>]*\bfile=/.test(e)) {
          console.error('error: XML document failed to validate against schema: external disk has no source');
          return 1;
        }
      }
      const name = tagText(xml, 'name');
      d.snapshots[name] = { xml };
      if (args.includes('--current')) d.current = name;
      write(s);
      return 0;
    }
    case 'snapshot-create-as': {
      if (s.failCreate) {
        console.error('error: injected create failure');
        return 1;
      }
      const t = resolve(s, args[1]);
      if (!t) {
        console.error("error: failed to get domain '" + args[1] + "'");
        return 1;
      }
      const d = t.d;
      const name = args[2];
      const desc = args[3] || '';
      const live = JSON.parse(JSON.stringify(d.live));
      const inactive = JSON.parse(JSON.stringify(d.inactive));
      const overlays = {};
      let memory = '';
      for (let i = 4; i < args.length; i++) {
        if (args[i] === '--diskspec') {
          const spec = args[++i];
          const m = spec.match(/^([^,]+),file=([^,]+)/);
          if (m) {
            const disk = diskOf(live, m[1]);
            touch(s, m[2], 'qcow2', disk ? disk.source : null);
            overlays[m[1]] = m[2];
          }
        } else if (args[i] === '--memspec') {
          const m = args[++i].match(/file=([^,]+)/);
          if (m) {
            memory = m[1];
            fs.mkdirSync(path.dirname(memory), { recursive: true });
            fs.writeFileSync(memory, '');
          }
        }
      }
      const parent = d.current || '';
      d.snapshots[name] = { xml: snapshotXml(s, name, desc, parent, live, inactive, overlays, memory, stateOf(s, d)) };
      for (const target of Object.keys(overlays)) {
        for (const def of [d.live, d.inactive]) {
          const disk = diskOf(def, target);
          if (disk) disk.source = overlays[target];
        }
      }
      d.current = name;
      write(s);
      return 0;
    }
    case 'snapshot-revert': {
      const t = resolve(s, args[1]);
      if (!t) {
        console.error("error: failed to get domain '" + args[1] + "'");
        return 1;
      }
      const d = t.d;
      const name = args[2];
      const snap = d.snapshots[name];
      if (!snap) {
        console.error('error: snapshot ' + name + ' does not exist');
        return 1;
      }
      const parts = snapshotParts(snap.xml);
      const isCurrent = d.current === name;
      const oldLive = diskOf(d.live, 'vda');
      const base = baseOf(s, oldLive.source);
      const ep = epoch(s);
      const stem = path.basename(base).replace(/\.qcow2$/, '');
      const newDisk = path.join(path.dirname(base), stem + '.' + ep);
      if (isCurrent) {
        // Reverting to the current snapshot keeps the current overlay: the new active name is a hard link of it.
        fs.linkSync(oldLive.source, newDisk);
        s.files[newDisk] = Object.assign({}, s.files[oldLive.source]);
      } else {
        touch(s, newDisk, 'qcow2', base);
        if (oldLive.source !== base && s.files[oldLive.source]) {
          // The state being left is discarded, as libvirt does; its snapshot metadata keeps the old name.
          try { fs.unlinkSync(oldLive.source); } catch { /* already gone */ }
          // Keep the qemu metadata: a preservation link may put the file back (its snapshot still names it).
        }
      }
      // A revert to the current snapshot makes that snapshot name the live overlay (libvirt 12.2). A revert to an
      // older snapshot keeps its <disks> overlay, and replaces it only when libvirt already discarded that file.
      if (isCurrent && parts.disks.vda) {
        snap.xml = rewriteSnapshotDisk(snap.xml, 'vda', newDisk);
      } else if (parts.disks.vda && !fs.existsSync(parts.disks.vda)) {
        const ep2 = epoch(s);
        const newSnap = path.join(path.dirname(base), stem + '.' + ep2);
        touch(s, newSnap, 'qcow2', base);
        snap.xml = rewriteSnapshotDisk(snap.xml, 'vda', newSnap);
      }
      const newState = args.includes('--running') ? 'running'
        : args.includes('--paused') ? 'paused' : (parts.state || 'shut off');
      // The cdrom (snapshot='no') gets an overlay of its own, backed by the ISO; a running guest keeps it. The eject
      // cleared the live and inactive trays, so the snapshot's embedded domain still knows the disc.
      const saved = snapshotParts(snap.xml);
      const savedDomain = saved.domainXml ? parseDomain(saved.domainXml, s) : null;
      const cdrom = [d.live, d.inactive, savedDomain].filter(Boolean)
        .map(x => x.disks.find(y => y.device === 'cdrom' && y.source)).find(Boolean);
      const isoBase = cdrom ? baseOf(s, cdrom.source) : '';
      let isoOverlay = '';
      if (isoBase) {
        const isoStem = path.basename(isoBase).replace(/\.[a-z]+$/, '');
        isoOverlay = path.join(path.dirname(isoBase), isoStem + '.' + ep);
        touch(s, isoOverlay, 'qcow2', isoBase);
      }
      for (const def of [d.live, d.inactive]) {
        const disk = diskOf(def, 'vda');
        if (disk) disk.source = newDisk;
        const media = def.disks.find(x => x.device === 'cdrom');
        if (media) media.source = def === d.live ? isoOverlay : isoBase;
      }
      if (isCurrent) {
        // libvirt rewrites the snapshot's embedded <domain> to the pair the revert made, not just its <disks>.
        snap.xml = rewriteDomainSource(snap.xml, 'vda', newDisk);
        if (isoOverlay) snap.xml = rewriteDomainSource(snap.xml, 'sda', isoOverlay);
      }
      if (newState === 'shut off') d.live = JSON.parse(JSON.stringify(d.inactive));
      d.state = newState;
      if (t.name === s.name) s.state = newState;
      d.current = name;
      write(s);
      return 0;
    }
    case 'change-media': {
      const t = resolve(s, args[1]);
      if (!t) {
        console.error("error: failed to get domain '" + args[1] + "'");
        return 1;
      }
      const d = t.d;
      const target = args[2];
      const isEject = args.includes('--eject');
      const isUpdate = args.includes('--update');
      const force = args.includes('--force');
      const file = !isEject && args[3] && !args[3].startsWith('--') ? args[3] : '';
      if (args.includes('--live') && stateOf(s, d) !== 'shut off' && !force) {
        console.error('error: Failed to update media: device is locked by the guest');
        return 1;
      }
      const liveMedia = diskOf(d.live, target);
      const inactiveMedia = diskOf(d.inactive, target);
      if (isEject) {
        if (liveMedia) liveMedia.source = '';
        if (inactiveMedia) inactiveMedia.source = '';
      } else if (isUpdate) {
        if (liveMedia) liveMedia.source = file;
        if (inactiveMedia) inactiveMedia.source = file;
      } else {
        const tray = args.includes('--live') ? liveMedia : inactiveMedia;
        if (tray && tray.source) {
          console.error('error: Failed to update media: the tray is not empty');
          return 1;
        }
        if (liveMedia) liveMedia.source = file;
        if (inactiveMedia) inactiveMedia.source = file;
      }
      if (stateOf(s, d) === 'shut off') d.live = JSON.parse(JSON.stringify(d.inactive));
      write(s);
      return 0;
    }
    case 'pool-list':
      console.log('bosun-vfix');
      return 0;
    case 'pool-dumpxml':
      console.log("<pool type='dir'><name>bosun-vfix</name><target><path>" +
        path.join(WORLD, 'var/lib/libvirt/images') + '</path></target></pool>');
      return 0;
    case 'pool-destroy':
    case 'pool-undefine':
      return 0;
    default:
      console.error('error: unknown command ' + cmd);
      return 1;
  }
}

function qemuImg(args) {
  const s = read();
  const chain = args.includes('--backing-chain');
  const json = args.includes('--output=json');
  const p = args[args.length - 1];
  if (!fs.existsSync(p)) {
    console.error("qemu-img: Could not open '" + p + "': No such file or directory");
    return 1;
  }
  const list = chainOf(s, p);
  if (!json) {
    for (const file of list) {
      console.log('image: ' + file);
      console.log('file format: ' + (fmtOf(s, file) || 'raw'));
      const b = backingOf(s, file);
      if (b) console.log('backing file: ' + b);
      console.log('');
    }
    return 0;
  }
  const obj = (file, ind) => {
    const pad = ' '.repeat(ind);
    const b = backingOf(s, file);
    const lines = [pad + '{'];
    lines.push(pad + '    "children": [');
    lines.push(pad + '        {');
    lines.push(pad + '            "name": "file",');
    lines.push(pad + '            "info": {');
    lines.push(pad + '                "children": [],');
    lines.push(pad + '                "filename": "' + file + '",');
    lines.push(pad + '                "format": "file",');
    lines.push(pad + '                "virtual-size": 197120');
    lines.push(pad + '            }');
    lines.push(pad + '        }');
    lines.push(pad + '    ],');
    lines.push(pad + '    "filename": "' + file + '",');
    lines.push(pad + '    "format": "' + (fmtOf(s, file) || 'raw') + '",');
    lines.push(pad + '    "virtual-size": 1073741824' + (b ? ',' : ''));
    if (b) {
      lines.push(pad + '    "full-backing-filename": "' + b + '",');
      lines.push(pad + '    "backing-filename": "' + b + '"');
    }
    lines.push(pad + '}');
    return lines.join('\n');
  };
  if (chain) console.log('[\n' + list.map(f => obj(f, 4)).join(',\n') + '\n]');
  else console.log(obj(p, 0));
  return 0;
}

const tool = process.argv[2];
const args = process.argv.slice(3);
if (process.env.VM_FAKE_LOG) {
  try { fs.appendFileSync(process.env.VM_FAKE_LOG, tool + ' ' + args.join(' ') + '\n'); } catch { /* logging is optional */ }
}
let rc = 1;
try {
  rc = tool === 'qemu-img' ? qemuImg(args) : virsh(args);
} catch (err) {
  console.error('error: ' + (err && err.message ? err.message : err));
  rc = 1;
}
process.exit(rc);
