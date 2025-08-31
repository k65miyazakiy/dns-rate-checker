# Build stage
FROM node:18-alpine AS builder

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY tsconfig.json ./

# Install dependencies
RUN npm ci --only=production && npm ci --only=development

# Copy source code
COPY src/ ./src/
COPY config/ ./config/

# Build the application
RUN npm run build

# Production stage
FROM node:24-alpine AS production

# Create non-root user
RUN addgroup -g 1001 -S nodejs
RUN adduser -S dnstest -u 1001

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install only production dependencies
RUN npm ci --only=production && npm cache clean --force

# Copy built application from builder stage
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/config ./config
COPY --from=builder /app/src/resources ./dist/resources

# Create results directory
RUN mkdir -p /app/results && chown -R dnstest:nodejs /app/results
RUN chown -R dnstest:nodejs /app

# Switch to non-root user
USER dnstest

# Set environment variables
ENV NODE_ENV=production
ENV LOG_LEVEL=info
ENV CONFIG_PATH=/app/config/test-config.json
ENV RESULTS_DIR=/app/results

# Expose health check endpoint (if needed)
EXPOSE 8080

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "console.log('healthy')" || exit 1

# Command to run the application
CMD ["node", "dist/index.js"]