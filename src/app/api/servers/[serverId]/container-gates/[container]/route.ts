import type { NextRequest } from 'next/server';
import {
  DELETE as deleteGate, GET as getGate, PUT as putGate,
} from '@/app/api/servers/[serverId]/gates/[kind]/[name]/route';

/** Compatibility alias: a container gate is a generic gate whose resource kind is "container". */
type Params = { params: Promise<{ serverId: string; container: string }> };

async function gateParams(params: Params['params']) {
  const { serverId, container } = await params;
  return { params: Promise.resolve({ serverId, kind: 'container', name: container }) };
}

export async function GET(request: NextRequest, props: Params) {
  return getGate(request, await gateParams(props.params));
}

export async function PUT(request: NextRequest, props: Params) {
  return putGate(request, await gateParams(props.params));
}

export async function DELETE(request: NextRequest, props: Params) {
  return deleteGate(request, await gateParams(props.params));
}
