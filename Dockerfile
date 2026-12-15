FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY index.js ./
COPY src ./src
COPY public ./public
ENV NODE_ENV=production DB_FILE=/data/wishlist.db PORT=3000
VOLUME /data
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "index.js"]
