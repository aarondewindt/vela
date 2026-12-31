# Dockerfile for devcontainer (minimal example)
# Based on the current devcontainer image from the template
FROM mcr.microsoft.com/devcontainers/typescript-node:1-20-bullseye

# Install any necessary system dependencies here
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        libpq-dev \
    && rm -rf /var/lib/apt/lists/*

# Install OpenCode CLI tools if needed
RUN curl -fsSL https://github.com/OpenCode/cli/releases/download/v1.0.0/opencode-cli-linux-amd64 -o /usr/local/bin/opencode \
    && chmod +x /usr/local/bin/opencode

# Copy project files
WORKDIR /workspaces/vela
COPY . .

# Install Node dependencies
RUN yarn install --frozen-lockfile

# Expose ports for the app and dev tools
EXPOSE 3000 5050 9999

CMD ["sleep", "infinity"]
