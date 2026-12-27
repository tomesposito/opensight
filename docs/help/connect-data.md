---
{
  "title": "How do I turn a CSV into a dataset?",
  "summary": "Authors can import a CSV on their computer, check the rows and save a dataset for analysis.",
  "audience": "Authors",
  "mode": "Local workspace",
  "prerequisites": "Start a [local workspace](/docs/getting-started/#run-locally) with the local API. Use a small CSV with headings. The public demo cannot import files. Local uploads expire after 24 hours.",
  "keywords": "connect data file import upload source spreadsheet database postgres prepare",
  "revision": "v1",
  "related": [
    "sample",
    "ask",
    "build"
  ],
  "visibility": "public",
  "recovery": "Using a database instead? Your operator must configure a hosted connection first. In **Data** under **Data sources**, choose **PostgreSQL** and look for **Prepare PostgreSQL data**. If it’s missing, check the [connector guide](/docs/connectors/) with the operator. Never enter credentials in a file upload."
}
---

## Find your datasets
Open **Data** in the navigation.

## Choose the dataset list
Select **Datasets** under **Data sources**.

## Start a dataset
Select **Create dataset**.
![Create dataset is at the upper right of the dataset list.](dataset.png)

## Choose a file source
Select **Upload file**. The file picker opens.
![The upload form has File, File format, Delimiter and Upload to staging.](upload.png)

## Select your CSV
Choose your file under **File**. The format should read **CSV**.

## Stage the upload
Select **Upload to staging**. The preparation screen opens.

## Check the imported rows
Open **Preview**. Compare a row and the column types with your original file before continuing.
![Sample order dates, regions and numeric revenue values in the preparation preview.](preview.png)

## Name your dataset
Enter a recognizable name in **Dataset name**.

## Save the result
Select **Save pipeline**. The dataset details should open with your chosen name.
![Save pipeline is in the toolbar beside Export bundle.](save.png)
