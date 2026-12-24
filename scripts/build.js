import * as esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import overloadPlugin from '@jyostudio/overload/esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, '../src');
const distDir = path.resolve(__dirname, '../dist');
const packageJson = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf-8'));

// 公共入口 index/loader 与每个格式子目录的 index.ts 均为独立入口，共享 chunk 由 esbuild 拆分。
const topLevelEntries = fs.readdirSync(srcDir)
    .filter(file => file.endsWith('.ts'))
    .map(file => path.join(srcDir, file));
const formatsDir = path.join(srcDir, 'formats');
const formatEntries = fs.existsSync(formatsDir)
    ? fs.readdirSync(formatsDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => path.join(formatsDir, entry.name, 'index.ts'))
        .filter(file => fs.existsSync(file))
    : [];
const entryPoints = [
    ...topLevelEntries,
    ...formatEntries
];

function cleanOldBundles(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const target = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            cleanOldBundles(target);
        } else if (entry.name.endsWith('.js') || entry.name.endsWith('.js.map')) {
            fs.rmSync(target, { force: true });
        }
    }
}

async function build() {
    try {
        cleanOldBundles(distDir);

        let overloadReport;
        await esbuild.build({
            entryPoints: entryPoints,
            outdir: distDir,
            bundle: true, // Bundle to handle dependencies and path rewriting
            splitting: true, // Enable code splitting for shared chunks
            format: 'esm', // Output ESM
            minify: true, // Minify output
            sourcemap: true, // Generate source maps
            target: ['esnext'], // Target modern environments
            platform: 'neutral', // Neutral platform (works for browser and node)
            mainFields: ['module', 'main'], // Prefer module field, fallback to main
            external: [], // Mark dependencies as external
            plugins: [overloadPlugin({
                include: /[\\/]src[\\/]/,
                onReport(value) { overloadReport = value; }
            })],
        });
        if (!overloadReport) throw new Error('overload AOT 插件未运行：缺少 onReport 报告。');
        console.log('overload AOT:', JSON.stringify(overloadReport ?? null));
        console.log(`Build completed successfully! (${entryPoints.length} entries)`);
    } catch (error) {
        console.error('Build failed:', error);
        process.exit(1);
    }
}

build();
