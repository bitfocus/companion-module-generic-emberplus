import { describe, it, expect } from 'vitest'
import { Model as EmberModel } from '@phillipivan/emberplus-connection'
import { discoveredPaths, DiscoveryPatterns, discoverTree, type PathElement } from '../discovery.js'

const { ElementType, ParameterType } = EmberModel

/** A path of elements from `Name:number` pairs, eg `Inputs:1.Ch1:3.Gain:2`; a bare number has no identifier */
function elements(text: string): PathElement[] {
	return text.split('.').map((part) => {
		const [identifier, number] = part.includes(':') ? part.split(':') : [undefined, part]
		return identifier === undefined ? { number: Number(number) } : { number: Number(number), identifier }
	})
}

describe('DiscoveryPatterns', () => {
	const matches = (patterns: string, path: string) => DiscoveryPatterns.parse(patterns).matches(elements(path))
	const walks = (patterns: string, path: string) => DiscoveryPatterns.parse(patterns).shouldWalk(elements(path))

	it.each([
		['Inputs.*.Gain', 'Inputs:1.Ch1:3.Gain:2', true],
		['Inputs.*.Gain', 'Inputs:1.Ch1:3.Trim:2', false],
		['Inputs.*.Gain', 'Inputs:1.Ch1:3.Eq:4.Gain:2', false],
		['Inputs.**.Gain', 'Inputs:1.Ch1:3.Eq:4.Gain:2', true],
		['Inputs.**', 'Inputs:1.Ch1:3', true],
		['Mixer.Channel*.Fader', 'Mixer:2.Channel12:5.Fader:1', true],
		['Mixer.Channel*.Fader', 'Mixer:2.Aux1:5.Fader:1', false],
		['**', 'Anything:4.At:2.All:9', true],
	])('%s matches %s: %s', (patterns, path, expected) => {
		expect(matches(patterns, path)).toBe(expected)
	})

	// Each element by its number as well as its identifier, so numeric paths and mixed ones work
	it.each([
		['1.3.**', 'Inputs:1.Ch1:3.Gain:2', true],
		['1.*.2', 'Inputs:1.Ch1:3.Gain:2', true],
		['Inputs.3.Gain', 'Inputs:1.Ch1:3.Gain:2', true],
		['1.3.2', '1.3.2', true],
	])('%s matches by number %s: %s', (patterns, path, expected) => {
		expect(matches(patterns, path)).toBe(expected)
	})

	// The stagetec module compared numeric paths as text, so 1.1 took in 1.10
	it('matches element by element, never by text prefix', () => {
		expect(matches('1.1.**', '1.10.2')).toBe(false)
		expect(matches('1.1.**', '1.1.2')).toBe(true)
		expect(matches('In*', 'Main:1')).toBe(false)
	})

	it('is case-sensitive, and takes regular expression characters as they are', () => {
		expect(matches('inputs.**', 'Inputs:1.Gain:2')).toBe(false)
		expect(matches('Gain (dB)', 'Gain (dB):1')).toBe(true)
		expect(matches('Gain.dB', 'GainXdB:1')).toBe(false)
	})

	it('excludes with !, whatever the order', () => {
		const patterns = 'Mixer.**, !Mixer.*.Meters.**'
		expect(matches(patterns, 'Mixer:1.Ch1:2.Fader:1')).toBe(true)
		expect(matches(patterns, 'Mixer:1.Ch1:2.Meters:3.L:1')).toBe(false)
		expect(matches('!Mixer.*.Meters.**, Mixer.**', 'Mixer:1.Ch1:2.Meters:3.L:1')).toBe(false)
	})

	it('discovers nothing from excludes alone, or no patterns', () => {
		expect(DiscoveryPatterns.parse('!Mixer.**').isEmpty).toBe(true)
		expect(DiscoveryPatterns.parse('').isEmpty).toBe(true)
		expect(DiscoveryPatterns.parse(undefined).isEmpty).toBe(true)
		expect(DiscoveryPatterns.parse(' , ').isEmpty).toBe(true)
		expect(matches('', 'Mixer:1')).toBe(false)
	})

	it('takes / as well as ., and ignores empty patterns and spaces around them', () => {
		expect(matches(' Inputs/*/Gain , ', 'Inputs:1.Ch1:3.Gain:2')).toBe(true)
		expect(DiscoveryPatterns.parse('Inputs..Gain').isEmpty).toBe(true)
	})

	it('walks a node only while a pattern could match below it', () => {
		expect(walks('Inputs.*.Gain', 'Inputs:1')).toBe(true)
		expect(walks('Inputs.*.Gain', 'Inputs:1.Ch1:3')).toBe(true)
		// Gain would be the match itself: nothing below it can match
		expect(walks('Inputs.*.Gain', 'Inputs:1.Ch1:3.Gain:2')).toBe(false)
		expect(walks('Inputs.*.Gain', 'Outputs:2')).toBe(false)
		expect(walks('Inputs.**', 'Inputs:1.Ch1:3.Eq:4')).toBe(true)
		expect(walks('**.Gain', 'Anything:4.Deep:5')).toBe(true)
	})

	it("doesn't walk a node an exclude ending in ** takes in whole", () => {
		const patterns = 'Mixer.**, !Mixer.*.Meters.**'
		expect(walks(patterns, 'Mixer:1.Ch1:2')).toBe(true)
		expect(walks(patterns, 'Mixer:1.Ch1:2.Meters:3')).toBe(false)
		expect(walks(patterns, 'Mixer:1.Ch1:2.Meters:3.Sub:1')).toBe(false)
		// An exclude of one element doesn't stop the walk below it
		expect(walks('Mixer.**, !Mixer.*.Meters', 'Mixer:1.Ch1:2.Meters:3')).toBe(true)
	})
})

/**
 * A fake client over a tree whose nodes' children are loaded only by a GetDirectory, as a provider's are. Each node
 * is `{ id, children? }`, a parameter `{ id, parameter }`, and so on
 */
type Spec =
	| { id: string; children: Spec[]; offline?: boolean }
	| { id: string; parameter: true; stream?: boolean }
	| { id: string; fn: true }
	| { id: string; matrix: true }

function fakeClient(top: Spec[], { failing = [] as string[] } = {}) {
	const pending = new Map<EmberModel.NumberedTreeNode<EmberModel.EmberElement>, Spec[]>()
	const requests: string[] = []
	const masks: Array<EmberModel.FieldFlags | undefined> = []
	const build = (specs: Spec[], parent?: EmberModel.NumberedTreeNode<EmberModel.EmberElement>, prefix = '') =>
		new Map(
			specs.map((spec, i) => {
				const number = i + 1
				const path = prefix ? `${prefix}.${number}` : `${number}`
				let contents: EmberModel.EmberElement
				if ('children' in spec) {
					contents = new EmberModel.EmberNodeImpl(spec.id)
					if (spec.offline) contents.isOnline = false
				} else if ('parameter' in spec) {
					contents = new EmberModel.ParameterImpl(ParameterType.Integer, spec.id, undefined, 0)
					if (spec.stream) (contents as EmberModel.Parameter).streamIdentifier = 1
				} else if ('fn' in spec) {
					contents = new EmberModel.EmberFunctionImpl(spec.id)
				} else {
					contents = new EmberModel.MatrixImpl(spec.id)
				}
				const node = new EmberModel.NumberedTreeNodeImpl(number, contents)
				node.parent = parent
				;(node as unknown as { path: string }).path = path
				if ('children' in spec) pending.set(node, spec.children)
				return [number, node] as const
			}),
		)
	const tree = build(top)
	const client = {
		tree,
		getDirectory: async (node: EmberModel.NumberedTreeNode<EmberModel.EmberElement>, mask?: EmberModel.FieldFlags) => {
			const path = (node as unknown as { path: string }).path
			requests.push(path)
			masks.push(mask)
			if (failing.includes(path)) return { sentOk: true, response: Promise.reject(new Error('timed out')) }
			const children = pending.get(node)
			if (children) node.children = build(children, node, path)
			return { sentOk: true, response: Promise.resolve(node) }
		},
	}
	return { client: client as unknown as Parameters<typeof discoverTree>[0], requests, masks }
}

/** Inputs (1) with channels 1 and 2, each a Gain and Trim; Outputs (2) with a Level; a Recall function; a Router */
function device(): Spec[] {
	const channel = (id: string): Spec => ({
		id,
		children: [
			{ id: 'Gain', parameter: true },
			{ id: 'Trim', parameter: true },
		],
	})
	return [
		{ id: 'Inputs', children: [channel('Ch1'), channel('Ch2')] },
		{ id: 'Outputs', children: [{ id: 'Level', parameter: true }] },
		{ id: 'Recall', fn: true },
		{ id: 'Router', matrix: true },
	]
}

const limits = { nodes: 2048, parameters: 2048 }
const current = { isCurrent: () => true }

describe('discoverTree', () => {
	it('finds the parameters, functions and matrices the patterns match, with their paths', async () => {
		const { client } = fakeClient(device())
		const found = await discoverTree(client, DiscoveryPatterns.parse('Inputs.*.Gain, Recall, Router'), limits, current)
		expect(found.parameters.map(({ path, identifierPath }) => [path, identifierPath])).toEqual([
			['1.1.1', 'Inputs.Ch1.Gain'],
			['1.2.1', 'Inputs.Ch2.Gain'],
		])
		expect(found.functions.map(({ path }) => path)).toEqual(['3'])
		expect(found.matrices.map(({ path, identifierPath }) => [path, identifierPath])).toEqual([['4', 'Router']])
		expect(found.stopped).toBeUndefined()
	})

	// Each node walked is a GetDirectory and a subscription: only those the patterns lead to
	it('walks only the nodes the patterns lead to', async () => {
		const { client, requests } = fakeClient(device())
		await discoverTree(client, DiscoveryPatterns.parse('Inputs.Ch2.**'), limits, current)
		expect(requests).toEqual(['1', '1.2'])
	})

	it("doesn't walk a node an exclude takes in whole", async () => {
		const { client, requests } = fakeClient(device())
		const found = await discoverTree(client, DiscoveryPatterns.parse('Inputs.**, !Inputs.Ch1.**'), limits, current)
		expect(requests).toEqual(['1', '1.2'])
		expect(found.parameters.map(({ path }) => path)).toEqual(['1.2.1', '1.2.2'])
	})

	// The DTD's default is online; only one saying it is offline is left
	it("doesn't walk a node reporting itself offline", async () => {
		const top = device()
		;(top[0] as { offline?: boolean }).offline = true
		const { client, requests } = fakeClient(top)
		await discoverTree(client, DiscoveryPatterns.parse('**'), limits, current)
		expect(requests).toEqual(['2'])
	})

	// A provider may leave the values out of the children it lists for the default fields: they are the variables'
	it('asks for every field of what is below each node', async () => {
		const { client, masks } = fakeClient(device())
		await discoverTree(client, DiscoveryPatterns.parse('**'), limits, current)
		expect(masks.length).toBeGreaterThan(0)
		expect(masks.every((mask) => mask === EmberModel.FieldFlags.All)).toBe(true)
	})

	it('sends nothing for a node an earlier walk loaded', async () => {
		const { client, requests } = fakeClient(device())
		const loaded = new WeakSet<object>()
		await discoverTree(client, DiscoveryPatterns.parse('**'), limits, { ...current, loaded })
		requests.length = 0
		const again = await discoverTree(client, DiscoveryPatterns.parse('**'), limits, { ...current, loaded })
		expect(requests).toEqual([])
		expect(again.parameters).toHaveLength(5)
		expect(again.nodesWalked).toBe(4)
	})

	// A path lookup loads a node with the default fields, which may lack the values
	it('loads again a node it has children for that no walk loaded', async () => {
		const { client, requests } = fakeClient(device())
		await discoverTree(client, DiscoveryPatterns.parse('**'), limits, current)
		requests.length = 0
		await discoverTree(client, DiscoveryPatterns.parse('**'), limits, { ...current, loaded: new WeakSet() })
		expect(requests).toEqual(['1', '2', '1.1', '1.2'])
	})

	// Breadth-first: the limit cuts the deepest level everywhere, rather than finishing one branch
	it('stops at the node limit, walking breadth-first', async () => {
		const { client, requests } = fakeClient(device())
		const found = await discoverTree(client, DiscoveryPatterns.parse('**'), { ...limits, nodes: 3 }, current)
		expect(requests).toEqual(['1', '2', '1.1'])
		expect(found.stopped).toBe('nodes')
		expect(found.nodesWalked).toBe(3)
		// Outputs' Level, on the second level, was found; Ch2's parameters, on the third, weren't all
		expect(found.parameters.map(({ path }) => path)).toEqual(['2.1', '1.1.1', '1.1.2'])
	})

	it('stops at the parameter limit', async () => {
		const { client } = fakeClient(device())
		const found = await discoverTree(client, DiscoveryPatterns.parse('**'), { ...limits, parameters: 2 }, current)
		expect(found.stopped).toBe('parameters')
		expect(found.parameters).toHaveLength(2)
	})

	it('goes on past a node that fails to load, and reports it', async () => {
		const { client } = fakeClient(device(), { failing: ['1.1'] })
		const failed: string[] = []
		const found = await discoverTree(client, DiscoveryPatterns.parse('**'), limits, {
			...current,
			onError: (path) => failed.push(path),
		})
		expect(failed).toEqual(['1.1'])
		expect(found.parameters.map(({ path }) => path)).toEqual(['2.1', '1.2.1', '1.2.2'])
	})

	// A host change or a newer discovery: what it found is for a client or config no longer in use
	it('stops once no longer wanted, and says so', async () => {
		const { client, requests } = fakeClient(device())
		const found = await discoverTree(client, DiscoveryPatterns.parse('**'), limits, {
			isCurrent: () => requests.length < 1,
			concurrency: 1,
		})
		expect(found.abandoned).toBe(true)
		expect(requests).toEqual(['1'])
		expect(found.parameters).toEqual([])
	})

	it('sends nothing with no pattern that includes', async () => {
		const { client, requests } = fakeClient(device())
		const found = await discoverTree(client, DiscoveryPatterns.parse('!Inputs.**'), limits, current)
		expect(requests).toEqual([])
		expect(found.parameters).toEqual([])
	})

	it('has up to the concurrency of GetDirectories waiting at once', async () => {
		const wide: Spec[] = Array.from({ length: 10 }, (_, i) => ({
			id: `N${i}`,
			children: [{ id: 'P', parameter: true }],
		}))
		const { client } = fakeClient(wide)
		let waiting = 0
		let most = 0
		const slow = {
			tree: client.tree,
			getDirectory: async (node: EmberModel.NumberedTreeNode<EmberModel.EmberElement>) => {
				waiting++
				most = Math.max(most, waiting)
				const result = await client.getDirectory(node)
				await new Promise((resolve) => setTimeout(resolve, 5))
				waiting--
				return result
			},
		}
		const found = await discoverTree(slow, DiscoveryPatterns.parse('**'), limits, {
			...current,
			concurrency: 3,
		})
		expect(most).toBe(3)
		expect(found.parameters).toHaveLength(10)
	})

	// Discovery never invokes a function, and never subscribes to a stream: it only lists them
	it('lists stream parameters like any other', async () => {
		const { client } = fakeClient([{ id: 'Meters', children: [{ id: 'L', parameter: true, stream: true }] }])
		const found = await discoverTree(client, DiscoveryPatterns.parse('**'), limits, current)
		expect(found.parameters.map(({ path }) => path)).toEqual(['1.1'])
		expect(found.parameters[0].element.contents.type).toBe(ElementType.Parameter)
	})
})

describe('discoveredPaths', () => {
	/** A discovered element at a path of `Name:number` pairs, as `elements` reads them */
	const at = (text: string) => {
		const path = elements(text)
		return { path: path.map(({ number }) => number).join('.'), elements: path }
	}

	it('gives each its numeric path, without the option', () => {
		expect([...discoveredPaths([at('Inputs:1.Gain:2')], false)]).toEqual([['1.2', '1.2']])
	})

	// Some devices keep their identifiers while the numbers change
	it('gives each its path by identifiers, with the option', () => {
		expect([...discoveredPaths([at('Inputs:1.Ch1:3.Gain:2'), at('Outputs:2.Level:1')], true)]).toEqual([
			['1.3.2', 'Inputs.Ch1.Gain'],
			['2.1', 'Outputs.Level'],
		])
	})

	// getElementByPath takes a number where a segment matches no identifier
	it('stands an element without an identifier by its number', () => {
		expect(discoveredPaths([at('Inputs:1.3.Gain:2')], true).get('1.3.2')).toBe('Inputs.3.Gain')
	})

	const inputs = (identifier: string) => ({
		path: '1.2',
		elements: [
			{ number: 1, identifier: 'Inputs' },
			{ number: 2, identifier },
		],
	})

	// Legal in an identifier, and read back as they are
	it.each(['Gain [dB]', 'Input[L]', 'Gain (dB)', 'Line In', 'Gain#2'])(
		'gives a path by identifiers with %j',
		(identifier) => {
			expect(discoveredPaths([inputs(identifier)], true).get('1.2')).toBe(`Inputs.${identifier}`)
		},
	)

	// What an action or feedback would read as another path (resolvePath), or can't split
	it.each([
		['a . (a segment separator)', 'Gain.L'],
		['a / (read as .)', 'Gain/L'],
		['a numeric path in its last brackets (read alone)', 'Input[1]'],
		['a space at its end (trimmed)', 'Gain '],
		['nothing', ''],
	])('keeps the numeric path for an identifier with %s', (_name, identifier) => {
		expect(discoveredPaths([inputs(identifier)], true).get('1.2')).toBe('1.2')
	})

	// The last brackets in the whole path count: a later segment's take precedence
	it('keeps the numeric path for a numeric bracket on the way, but not one a later bracket outranks', () => {
		const path = (first: string, last: string) => ({
			path: '1.2',
			elements: [
				{ number: 1, identifier: first },
				{ number: 2, identifier: last },
			],
		})
		expect(discoveredPaths([path('Ch[3]', 'Gain')], true).get('1.2')).toBe('1.2')
		expect(discoveredPaths([path('Ch[3]', 'Gain [dB]')], true).get('1.2')).toBe('Ch[3].Gain [dB]')
	})

	it('keeps a space within, or at the start of a segment after the first', () => {
		expect(discoveredPaths([inputs(' Gain')], true).get('1.2')).toBe('Inputs. Gain')
	})

	// Identifiers that are digits would make a path read as numbers, finding other elements
	it('keeps the numeric path where the identifiers make one of digits only', () => {
		const found = {
			path: '1.2',
			elements: [
				{ number: 1, identifier: '5' },
				{ number: 2, identifier: '7' },
			],
		}
		expect(discoveredPaths([found], true).get('1.2')).toBe('1.2')
		// Digits standing for the elements' own numbers are their numeric path anyway
		expect(discoveredPaths([{ path: '1.2', elements: [{ number: 1 }, { number: 2 }] }], true).get('1.2')).toBe('1.2')
	})

	it('gives a path by identifiers to the first element only, the rest keeping their numbers', () => {
		const first = {
			path: '1.2',
			elements: [
				{ number: 1, identifier: 'In' },
				{ number: 2, identifier: 'Gain' },
			],
		}
		const second = {
			path: '1.3',
			elements: [
				{ number: 1, identifier: 'In' },
				{ number: 3, identifier: 'Gain' },
			],
		}
		expect([...discoveredPaths([first, second], true)]).toEqual([
			['1.2', 'In.Gain'],
			['1.3', '1.3'],
		])
	})
})
