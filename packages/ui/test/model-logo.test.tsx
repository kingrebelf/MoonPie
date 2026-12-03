import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GeneratorLogo, ModelLogo, ModelLogoProvider, familyMark, type ModelLogoLoader } from '../src/components/model-logo';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('ModelLogo', () => {
  it('shows the family initials on its series colour without a logo provider (the fallback)', () => {
    const out = renderToStaticMarkup(<ModelLogo family="qwen" name="Qwen3.8 27B" maker="Qwen" uploader="unsloth" />);
    expect(out).toContain('mp-model-logo__mark');
    expect(out).toContain('>Qw<');
    expect(out).toContain('--mp-model-logo:var(--mp-series-1)');
    expect(out).not.toContain('<img');
    expect(out).toContain('aria-hidden="true"');
  });

  it('falls back to the first letters of the name for an unknown family', () => {
    expect(familyMark('other', 'audio.cpp-gguf')).toBe('au');
    expect(familyMark('other', '---')).toBe('?');
    expect(familyMark('gpt-oss')).toBe('GO');
  });

  it("shows the maker's logo with the uploader small in the corner, once the loader has answered", async () => {
    const asked: string[] = [];
    const load: ModelLogoLoader = async (name) => {
      asked.push(name);
      return name === 'nobody' ? null : `data:image/png;base64,${name}`;
    };
    const render = (node: React.ReactElement) => renderToStaticMarkup(<ModelLogoProvider load={load}>{node}</ModelLogoProvider>);
    // The first render asks; the answers are cached per name for the page.
    render(<ModelLogo family="qwen" maker="Qwen" uploader="unsloth" />);
    await tick();
    const out = render(<ModelLogo family="qwen" maker="Qwen" uploader="unsloth" size={40} />);
    expect(out).toContain('src="data:image/png;base64,Qwen"');
    expect(out).toContain('class="mp-model-logo__by" src="data:image/png;base64,unsloth"');
    expect(out).toContain('title="Qwen, uploaded by unsloth"');
    expect(out).toContain('mp-model-logo--image');

    // Same maker and uploader: one logo, no corner.
    const own = render(<ModelLogo family="qwen" maker="Qwen" uploader="qwen" />);
    expect(own).not.toContain('mp-model-logo__by');

    // No maker: the uploader's logo fills the tile. A name without a logo keeps the initials.
    render(<ModelLogo family="other" name="Mystery" uploader="nobody" />);
    await tick();
    expect(render(<ModelLogo family="other" name="Mystery" uploader="nobody" />)).toContain('>My<');
    expect(asked.filter((n) => n === 'Qwen')).toHaveLength(1);
  });

  it('shows a generator as its category icon while there is no logo, and its maker with the category badge once there is', async () => {
    const plain = renderToStaticMarkup(<GeneratorLogo kind="image" makers={['black-forest-labs']} name="FLUX.2 Klein 4B" />);
    expect(plain).toContain('mp-model-logo--bare');
    expect(plain).toContain('mp-tile');
    expect(plain).not.toContain('<img');
    expect(plain).not.toContain('mp-model-logo__badge');

    const load: ModelLogoLoader = async (name) => (name === 'hexgrad' ? 'data:image/png;base64,aGV4' : null);
    const render = (node: React.ReactElement) => renderToStaticMarkup(<ModelLogoProvider load={load}>{node}</ModelLogoProvider>);
    render(<GeneratorLogo kind="voice" makers={['hexgrad', 'ResembleAI', 'Systran']} name="Voice" />);
    await tick();
    const voice = render(<GeneratorLogo kind="voice" makers={['hexgrad', 'ResembleAI', 'Systran']} name="Voice" />);
    expect(voice).toContain('src="data:image/png;base64,aGV4"');
    expect(voice).toContain('mp-model-logo__badge');
    expect(voice).toContain('title="Voice: hexgrad, ResembleAI, Systran"');
    // A Studio picker: no badge. No maker at all (Blender's post-processing): the category icon.
    expect(render(<GeneratorLogo kind="voice" makers={['hexgrad']} kindBadge={false} />)).not.toContain('mp-model-logo__badge');
    expect(render(<GeneratorLogo kind="3d" makers={[null]} name="3D post" />)).toContain('mp-model-logo--bare');
  });
});
