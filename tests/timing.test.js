import test from 'node:test'
import assert from 'node:assert/strict'
import { activeLyricLine, completedTaps, backingTrack, vocalStart, scrollFraction, guitarScrollPosition } from '../src/lib/timing.js'

test('guitar scroll holds without active time and resumes at its reading position', () => {
  assert.equal(guitarScrollPosition(120, 0, 20, 1000), 120)
  assert.equal(guitarScrollPosition(120, 2, 20, 1000), 160)
  assert.equal(guitarScrollPosition(160, 2, 40, 1000), 240)
})

test('guitar seeking matches playback distance and stops at either end', () => {
  assert.equal(guitarScrollPosition(120, 10, 20, 1000), 320)
  assert.equal(guitarScrollPosition(120, -10, 20, 1000), 0)
  assert.equal(guitarScrollPosition(990, 10, 20, 1000), 1000)
  assert.equal(guitarScrollPosition(0, 10, 20, 0), 0)
})

const lines = ['VERSE 1', 'First line', 'CHORUS', 'Repeat', 'VERSE 2', 'Another line', 'CHORUS', 'Repeat']
const timings = [
  { line: 'First line', start_time: 5 },
  { line: 'Repeat', start_time: 12 },
  { line: 'Another line', start_time: 25 },
  { line: 'Repeat', start_time: 40 },
]
test('intro does not highlight the first lyric prematurely', () => {
  assert.equal(activeLyricLine(timings, lines, 0), -1)
  assert.equal(activeLyricLine(timings, lines, 4.99), -1)
})
test('imported timings skip headings and match repeated choruses in order', () => {
  assert.equal(activeLyricLine(timings, lines, 5), 1)
  assert.equal(activeLyricLine(timings, lines, 12), 3)
  assert.equal(activeLyricLine(timings, lines, 40), 7)
})
test('buffering preserves position and seeking backwards restores an earlier line', () => {
  assert.deepEqual([25, 25, 25, 6].map(t => activeLyricLine(timings, lines, t)), [5, 5, 5, 1])
})
test('tap-sync records that include headings remain aligned', () => {
  const full = [{ line: 'VERSE 1', start_time: 5 }, { line: 'First line', start_time: 5 }]
  assert.equal(activeLyricLine(full, lines, 5), 1)
})

test('verse and chorus headings do not prematurely complete the tap session', () => {
  const taps = { 0: 5, 1: 5, 2: 12, 3: 12 }
  assert.equal(completedTaps(lines, taps), 2)
  assert.equal(completedTaps(lines, { ...taps, 4: 25, 5: 25, 6: 40, 7: 40 }), 4)
})
test('sync and playback select the same recording and use consistent fallbacks', () => {
  const song = { reference_url: 'reference', instrumental_url: 'instrumental', audio_url: 'audio' }
  assert.equal(backingTrack(song, 'sheet'), 'reference')
  assert.equal(backingTrack(song, 'karaoke'), 'instrumental')
  assert.equal(backingTrack({ reference_url: 'reference' }, 'karaoke'), 'reference')
  assert.equal(backingTrack({ audio_url: 'audio' }, 'sheet'), 'audio')
})

test('an unmeasured song stays still even while the recording plays', () => {
  const start = vocalStart({ intro: 0 }, 'video')
  assert.equal(start, null)
  assert.equal(scrollFraction(45, start, 180), 0)
})

test('a vocal-start tap waits through the intro and fits the remaining video', () => {
  const start = vocalStart({}, 'video', 30)
  assert.equal(scrollFraction(20, start, 210), 0)
  assert.equal(scrollFraction(30, start, 210), 0)
  assert.equal(scrollFraction(120, start, 210), 0.5)
  assert.equal(scrollFraction(210, start, 210), 1)
  assert.equal(scrollFraction(220, start, 210), 1)
})

test('saved vocal starts skip headings and do not apply to another recording', () => {
  const song = { intro: 0, line_timings: [
    { line: 'VERSE 1', start_time: 0, source_url: 'reference' },
    { line: 'First sung line', start_time: 25 },
  ] }
  assert.equal(vocalStart(song, 'reference'), 25)
  assert.equal(vocalStart(song, 'instrumental'), null)
  assert.equal(vocalStart(song, 'instrumental', 12), 12)
  assert.equal(vocalStart({ intro: 15 }, 'reference'), 15)
  assert.equal(vocalStart({}, 'reference', 0), 0)
})

test('scroll waits for usable media duration instead of guessing a speed', () => {
  for (const duration of [0, NaN, Infinity, 20]) {
    assert.equal(scrollFraction(40, 20, duration), 0)
  }
})

test('approved agent start applies only to its recording and manual override still wins', () => {
  const song = { vocal_starts: { reference: { start_seconds: 24 } } }
  assert.equal(vocalStart(song, 'reference'), 24)
  assert.equal(vocalStart(song, 'karaoke'), null)
  assert.equal(vocalStart(song, 'reference', 30), 30)
})

test('buffering does not advance the sheet and seeking back restores its position', () => {
  assert.deepEqual([120, 120, 120, 30].map(t => scrollFraction(t, 30, 210)), [0.5, 0.5, 0.5, 0])
})

test('resuming from a manually chosen position does not jump and still ends with the video', () => {
  const anchor = { time: 100, progress: 0.25 }
  assert.equal(scrollFraction(100, 20, 200, anchor), 0.25)
  assert.equal(scrollFraction(150, 20, 200, anchor), 0.625)
  assert.equal(scrollFraction(200, 20, 200, anchor), 1)
  assert.equal(scrollFraction(20, 20, 200, anchor), 0)
})
