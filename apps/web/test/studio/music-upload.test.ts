import { describe, expect, it } from 'vitest';
import { musicVoiceUploadForm, songUploadProblem } from '../../src/api/endpoints/music-upload';
import { musicLicence } from '../../src/pages/studio/music-licence';

describe('song licence text', () => {
  it('says an upload is not for commercial use unless stated, and keeps the engine wording otherwise', () => {
    expect(musicLicence({ license: 'user upload', commercial_use: false })).toMatchObject({ tone: 'warn', title: 'Your upload: not for commercial use' });
    expect(musicLicence({ license: 'user upload', commercial_use: true })).toMatchObject({ tone: 'ok', title: 'Your upload: commercial use stated' });
    expect(musicLicence({ license: 'MIT', commercial_use: true }).title).toBe('Commercial use allowed');
    expect(musicLicence({ commercial_use: false }).title).toBe('Personal use only');
  });
});

describe('Sing my upload in a library voice', () => {
  it('accepts WAV, FLAC, MP3 and OGG files up to 90 MB', () => {
    expect(songUploadProblem({ name: 'demo.MP3', type: '', size: 1000 })).toBeNull();
    expect(songUploadProblem({ name: 'take', type: 'audio/flac', size: 1000 })).toBeNull();
    expect(songUploadProblem({ name: 'song.m4a', type: 'audio/mp4', size: 1000 })).toMatch(/WAV, FLAC, MP3 or OGG/);
    expect(songUploadProblem({ name: 'big.wav', type: 'audio/wav', size: 91 * 1024 * 1024 })).toMatch(/larger than 90 MB/);
    expect(songUploadProblem({ name: 'empty.ogg', type: 'audio/ogg', size: 0 })).toMatch(/empty/);
  });

  it('sends the file as multipart field song, with the voice, the licence choice and the voice settings', async () => {
    const form = musicVoiceUploadForm({ file: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }), filename: 'demo.wav', voice: 'v0000aaaa', similarity: 0.5, pitch: -12, quality: 'fast', commercial_use: false, name: 'Cover' });
    const song = form.get('song') as File;
    expect(song.name).toBe('demo.wav');
    expect(song.size).toBe(3);
    expect(Object.fromEntries([...form.entries()].filter(([k]) => k !== 'song'))).toEqual({ filename: 'demo.wav', voice: 'v0000aaaa', name: 'Cover', commercial_use: 'false', similarity: '0.5', pitch: '-12', quality: 'fast' });
    const plain = musicVoiceUploadForm({ file: new Blob([new Uint8Array([1])]), voice: 'v0000aaaa', commercial_use: true });
    expect(plain.get('commercial_use')).toBe('true');
    expect(plain.get('filename')).toBe('song');
    expect(plain.has('pitch')).toBe(false);
  });
});
