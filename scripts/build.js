import * as esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, '../src');
const distDir = path.resolve(__dirname, '../dist');
const packageJson = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf-8'));

// Get all dependencies to mark as external
// const external = [
//     ...Object.keys(packageJson.dependencies || {}),
//     ...Object.keys(packageJson.peerDependencies || {}),
//     // ...Object.keys(packageJson.devDependencies || {}), // Including devDependencies as they seem to be used in source
// ];

// Get all .ts files in src directory
const entryPoints = fs.readdirSync(srcDir)
    .filter(file => file.endsWith('.ts'))
    .map(file => path.join(srcDir, file));

async function build() {
    try {
        for (const file of fs.readdirSync(distDir)) {
            if (file.endsWith('.js') || file.endsWith('.js.map')) {
                fs.rmSync(path.join(distDir, file), { force: true });
            }
        }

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
        });
        console.log('Build completed successfully!');
    } catch (error) {
        console.error('Build failed:', error);
        process.exit(1);
    }
}

build();