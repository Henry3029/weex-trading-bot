module.exports = {
  apps: [
    {
      name: 'bigview-engine',
      script: './dist/AI.js',
      cwd: __dirname,
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
