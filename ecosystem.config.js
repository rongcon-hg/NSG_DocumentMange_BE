module.exports = {
  apps: [
    {
      name: "nsg-be",
      script: "server.js",
      cwd: "/var/www/nsg-be",
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: "650M",
      exp_backoff_restart_delay: 100,
      node_args: "--max-old-space-size=768",
      env: {
        NODE_ENV: "production",
        MALLOC_ARENA_MAX: "2",
      },
    },
  ],
};
