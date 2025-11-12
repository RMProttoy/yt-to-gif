# Base image
FROM node:22-bullseye

# Set working directory
WORKDIR /app

# Install Python (required by youtube-dl-exec) and wget/curl
RUN apt-get update && \
    apt-get install -y python3 python3-pip wget curl && \
    ln -s /usr/bin/python3 /usr/bin/python

# Optional: skip Python check for youtube-dl-exec
ENV YOUTUBE_DL_SKIP_PYTHON_CHECK=1

# Copy package.json and package-lock.json first for caching
COPY package*.json ./

# Install Node.js dependencies
RUN npm ci

# Copy the rest of the app
COPY . .

# Expose the port your app uses
EXPOSE 3000

# Start the app
CMD ["node", "index.js"]
